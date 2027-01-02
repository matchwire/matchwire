import { randomUUID } from "node:crypto";
import {
  addCandidateRefusal,
  cancelEvaluationRequest,
  candidacies,
  candidacyTransitions,
  closeDb,
  confirmInterviewSlot,
  createStaffInvitation,
  employments,
  getDb,
  impressions,
  interviewSlots,
  jobs,
  markStaffOnboarded,
  matchCards,
  matchDeclines,
  organizations,
  orgMemberships,
  type Person,
  persons,
  proposeInterviewSlot,
  requestEvaluation,
  respondToInterviewSlot,
  saveJobPeople,
  staffAuthUsers,
  staffRecordViewer,
  transitionCandidacy,
  messages,
  threadParticipants,
  threads,
  upsertJobBriefCriteria,
  upsertJobFitReport,
} from "@matchwire/db";
import {
  createTestDb,
  first,
  futureSlotStart,
  type TestDb,
  truncateAll,
  openCandidacyForTest,
  seedInterviewSlotForTest,
  surfaceForTest,
} from "@matchwire/db/testing";
import {
  assessCandidateAgainstPosting,
  assessmentReading,
  candidateProfileSchema,
  jobPostingSchema,
  MESSAGE_BODY_MAX_LENGTH,
  CANDIDATE_PROFILE_VERSION,
  JOB_POSTING_VERSION,
} from "@matchwire/schema";
import { and, asc, eq } from "drizzle-orm";
import { RouterContextProvider } from "react-router";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { signUpCandidate } from "./auth/candidate-actions.server";
import { acceptInvitation, signInStaff } from "./auth/staff-actions.server";
import type { AdvanceVerdictProfile, AdvanceVerdictWorkRow } from "./employer-decisions.server";
import { fitLineOf } from "./lib/job-fit-view";
import { getInstance, i18nextMiddleware } from "./i18n/i18next.server";
import { loader as staffShellLoader } from "./layouts/staff-shell";
import {
  action as decisionDetailAction,
  loader as decisionDetailLoader,
} from "./routes/decision-detail";
import { action as decisionsAction, loader as decisionsLoader } from "./routes/decisions";
import { loader as orgHomeLoader } from "./routes/org-home";

/**
 * Through the real database seam (ADR-0056), the staff shell badge reflects
 * open decisions; `/org/decisions` enforces rationale and addressee rules, preserves
 * typed refusals, and resurfaces schedules after compensation. Successful staff
 * sign-in lands on the home route.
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

async function signedInStaff(
  name = "Staff One",
  role: "member" | "evaluator" = "member",
): Promise<{
  cookie: string;
  personId: string;
  subjectToken: string;
  email: string;
  password: string;
}> {
  const email = `staff-${randomUUID()}@example.com`;
  const password = "staff password 123";
  const created = await createStaffInvitation(
    getDb(),
    { organizationId },
    { email, role, invitedByPersonId: inviterId },
  );
  const accepted = await acceptInvitation(new Request("http://localhost/org/invite"), {
    token: created.token,
    name,
    password,
  });
  if (!accepted.ok) throw new Error("invitation acceptance failed");
  const signedIn = await signInStaff(new Request("http://localhost/org/signin"), {
    email,
    password,
  });
  if (!signedIn.ok) throw new Error("staff sign-in failed");
  const [person] = await t.db.select().from(persons).where(eq(persons.email, email));
  if (person === undefined) throw new Error("staff person missing");
  // This suite exercises decisions, not first-run: complete onboarding so
  // the staff shell gate never bounces its home loads.
  await markStaffOnboarded(getDb(), { organizationId }, { personId: person.id });
  return {
    cookie: cookieOf(signedIn.headers),
    personId: person.id,
    subjectToken: person.subjectToken,
    email,
    password,
  };
}

/** A candidate the organization met on `jobId` (a released match card): the one a request may name. */
async function seedSurfacedCandidate(name: string, jobId: string): Promise<string> {
  const candidate = await seedCandidate(name);
  await surfaceForTest(t.db, { organizationId, personId: candidate.id, jobId });
  return candidate.id;
}

async function seedCandidate(name: string): Promise<Person> {
  return first(
    await t.db
      .insert(persons)
      .values({
        name,
        resume: {
          schemaVersion: CANDIDATE_PROFILE_VERSION,
          basics: { name },
          // A match card stands only while the person's intentions keep them in matching.
          mobility: "actively_looking",
        },
      })
      .returning(),
  );
}

async function seedJob(owners: string[]): Promise<string> {
  const jobId = first(
    await t.db
      .insert(jobs)
      .values({
        organizationId: organizationId,
        title: "Founding Engineer",
        posting: {
          schemaVersion: JOB_POSTING_VERSION,
          title: "Founding Engineer",
          description: "Build the marketplace.",
          hiringOrganization: { name: "matchwire" },
        },
        publishedAt: new Date(),
      })
      .returning(),
  ).id;
  await saveJobPeople(
    getDb(),
    { organizationId },
    { jobId, actorPersonId: null, people: { owners, interviewers: [] } },
  );
  return jobId;
}

/** Two candidate-accepted proposed slots on a screening_passed candidacy. */
async function seedScheduleDecision(
  ownerToken: string,
  candidateId: string,
  jobId: string,
): Promise<{ candidacyId: string; slotIds: string[] }> {
  const { candidacy } = await openCandidacyForTest(getDb(), { personId: candidateId, jobId });
  await transitionCandidacy(getDb(), staffRecordViewer({ organizationId }), {
    candidacyId: candidacy.id,
    to: "screening_passed",
    actorToken: ownerToken,
  });
  const slotIds: string[] = [];
  for (let index = 0; index < 2; index++) {
    const slot = await proposeInterviewSlot(
      getDb(),
      { organizationId },
      {
        candidacyId: candidacy.id,
        // Keep slots future-relative because freshness compares with real `now()`.
        startsAt: new Date(Date.now() + (index + 14) * 24 * 60 * 60 * 1000),
      },
    );
    await respondToInterviewSlot(getDb(), {
      personId: candidateId,
      slotId: slot.id,
      response: "accepted",
    });
    slotIds.push(slot.id);
  }
  return { candidacyId: candidacy.id, slotIds };
}

function formRequest(cookie: string, fields: Record<string, string>): Request {
  const body = new FormData();
  for (const [key, value] of Object.entries(fields)) body.set(key, value);
  return new Request("http://localhost/org/decisions", {
    method: "POST",
    body,
    headers: { cookie },
  });
}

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

type Unwrapped<T> = T extends { type: string; data: infer D } ? D : T;

function payloadOf<T>(result: T): Unwrapped<T> {
  const isWrappedData =
    typeof result === "object" &&
    result !== null &&
    "type" in result &&
    (result as { type: unknown }).type === "DataWithResponseInit";
  if (isWrappedData) {
    return (result as unknown as { data: Unwrapped<T> }).data;
  }
  return result as Unwrapped<T>;
}

const decide = async (cookie: string, fields: Record<string, string>) =>
  payloadOf(
    await decisionsAction({
      request: formRequest(cookie, { _action: "decide", ...fields }),
      params: {},
      context: new RouterContextProvider(),
    } as never),
  );

const loadStaffDecisions = async (cookie: string, search = "") => {
  const result = await runWithI18n(
    new Request(`http://localhost/org/decisions${search}`, { headers: { cookie } }),
    (context) =>
      decisionsLoader({
        request: new Request(`http://localhost/org/decisions${search}`, { headers: { cookie } }),
        params: {},
        context,
      } as never),
  );
  const answer = payloadOf(result);
  if (answer.realm !== "staff") throw new Error("expected the staff view");
  return answer;
};

/**
 * A reply decision for `staffPersonId`: a job thread where the candidate
 * spoke last (the reply arm's supply), routed to the staff member as the
 * job's owner, with the staff member seated on the employer side.
 */
async function seedReplyDecision(
  staffPersonId: string,
  candidateId: string,
  jobId: string,
): Promise<string> {
  const threadId = first(
    await t.db
      .insert(threads)
      .values({ organizationId, subjectKind: "job", subjectRef: jobId })
      .returning(),
  ).id;
  await t.db.insert(threadParticipants).values([
    { organizationId, threadId, personId: candidateId, role: "candidate" },
    { organizationId, threadId, personId: staffPersonId, role: "employer" },
  ]);
  await t.db.insert(messages).values({
    organizationId,
    threadId,
    senderPersonId: candidateId,
    origin: "human",
    body: "I have one question.",
  });
  return threadId;
}

describe("passing on a matched candidate and undoing the pass", () => {
  it("records match_passed and hides the card, restores it on undo-pass and returns no_open_card for inactive references", async () => {
    const owner = await signedInStaff("Owner");
    const candidate = await seedCandidate("Taro Candidate");
    const jobId = await seedJob([owner.personId]);
    const cardId = first(
      await t.db
        .insert(matchCards)
        .values({
          personId: candidate.id,
          jobId,
          organizationId,
          drawnAt: new Date(Date.now() - 24 * 60 * 60 * 1000),
          round: 1,
          position: 0,
        })
        .returning({ id: matchCards.id }),
    ).id;

    const before = await loadStaffDecisions(owner.cookie, "?tab=matched");
    expect(before.tab).toBe("matched");
    expect(before.entries.map((entry) => `${entry.kind}:${entry.ref}`)).toEqual([
      `matched:${cardId}`,
    ]);

    expect(await decide(owner.cookie, { kind: "matched", op: "pass", ref: cardId })).toEqual({
      ok: true,
    });
    const [pass] = await t.db.select().from(matchDeclines);
    expect(pass).toMatchObject({
      kind: "match_passed",
      jobId,
      personId: candidate.id,
      decidedBy: owner.personId,
      releasedAt: null,
    });
    const during = await loadStaffDecisions(owner.cookie);
    expect(during.counts.matched).toBe(0);
    expect(during.entries).toEqual([]);
    // Neither history gains a row: the pass is a suppression, not a record.
    expect(during.logEntries).toEqual([]);

    expect(await decide(owner.cookie, { kind: "matched", op: "undo-pass", ref: cardId })).toEqual({
      ok: true,
    });
    const [released] = await t.db.select().from(matchDeclines);
    expect(released?.releasedAt).not.toBeNull();
    expect(released?.releasedBy).toBe(owner.personId);
    const after = await loadStaffDecisions(owner.cookie, "?tab=matched");
    expect(after.entries.map((entry) => entry.ref)).toEqual([cardId]);

    // A second undo has nothing to release; a pass on a ref that no longer
    // stands (a foreign uuid) refuses without writing.
    expect(await decide(owner.cookie, { kind: "matched", op: "undo-pass", ref: cardId })).toEqual({
      refused: "no_open_card",
    });
    expect(await decide(owner.cookie, { kind: "matched", op: "pass", ref: randomUUID() })).toEqual({
      refused: "no_open_card",
    });
    expect(await t.db.select().from(matchDeclines)).toHaveLength(1);
  });
});

describe("inline replies from decision cards", () => {
  it("AC12: writes one company reply, rejects blank or overlong text with 400 and denies nonparticipants", async () => {
    const owner = await signedInStaff("Owner");
    const candidate = await seedCandidate("Taro Candidate");
    const jobId = await seedJob([owner.personId]);
    const threadId = await seedReplyDecision(owner.personId, candidate.id, jobId);

    const queue = await loadStaffDecisions(owner.cookie);
    expect(queue.entries.map((entry) => `${entry.kind}:${entry.ref}`)).toContain(
      `reply:${threadId}`,
    );

    expect(await decide(owner.cookie, { kind: "reply", threadId, body: "   \n  " })).toEqual({
      refused: "reply_body_required",
    });
    expect(
      await decide(owner.cookie, {
        kind: "reply",
        threadId,
        body: "a".repeat(MESSAGE_BODY_MAX_LENGTH + 1),
      }),
    ).toEqual({ refused: "reply_body_too_long" });
    expect(await t.db.select().from(messages)).toHaveLength(1);

    // A full-staff member who is neither the job's staff nor an admin: the
    // seam refuses, zero writes.
    const outsider = await signedInStaff("Outsider");
    expect(
      await decide(outsider.cookie, { kind: "reply", threadId, body: "Let me interrupt." }),
    ).toEqual({ refused: "not_thread_staff" });
    expect(await t.db.select().from(messages)).toHaveLength(1);

    expect(
      await decide(owner.cookie, {
        kind: "reply",
        threadId,
        body: "  How about next Tuesday? ",
      }),
    ).toEqual({ ok: true });
    const rows = await t.db.select().from(messages).orderBy(asc(messages.createdAt));
    expect(rows).toHaveLength(2);
    expect(rows[1]?.senderPersonId).toBe(owner.personId);
    expect(rows[1]?.body).toBe("How about next Tuesday?");
    // The employer answered last: the decision leaves the queue.
    const after = await loadStaffDecisions(owner.cookie);
    expect(after.entries.map((entry) => `${entry.kind}:${entry.ref}`)).not.toContain(
      `reply:${threadId}`,
    );
  });

  it("AC4: permits removable whitespace, returns a typed error after trimming and rejects raw bodies over twice the limit as invalid_submission", async () => {
    const owner = await signedInStaff("Owner");
    const candidate = await seedCandidate("Taro Candidate");
    const jobId = await seedJob([owner.personId]);
    const threadId = await seedReplyDecision(owner.personId, candidate.id, jobId);

    // Raw 2×MAX+1: past the boundary ceiling — the zod arm refuses before trim.
    const boundaryCeiling = MESSAGE_BODY_MAX_LENGTH * 2;
    expect(
      await decide(owner.cookie, {
        kind: "reply",
        threadId,
        body: "€".repeat(boundaryCeiling + 1),
      }),
    ).toEqual({ refused: "invalid_submission" });
    // Raw 2×MAX with MAX+1 after trim: inside the boundary, over the message ceiling.
    expect(
      await decide(owner.cookie, {
        kind: "reply",
        threadId,
        body: `${" ".repeat(MESSAGE_BODY_MAX_LENGTH - 1)}${"a".repeat(MESSAGE_BODY_MAX_LENGTH + 1)}`,
      }),
    ).toEqual({ refused: "reply_body_too_long" });
    expect(await t.db.select().from(messages)).toHaveLength(1);
    // Raw exactly 2×MAX, MAX after trim: the padded body writes.
    const padded = `${" ".repeat(MESSAGE_BODY_MAX_LENGTH)}${"€".repeat(MESSAGE_BODY_MAX_LENGTH)}`;
    expect(padded).toHaveLength(boundaryCeiling);
    expect(await decide(owner.cookie, { kind: "reply", threadId, body: padded })).toEqual({
      ok: true,
    });
    const rows = await t.db.select().from(messages).orderBy(asc(messages.createdAt));
    expect(rows).toHaveLength(2);
    expect(rows[1]?.body).toBe("€".repeat(MESSAGE_BODY_MAX_LENGTH));
  });

  it("AC12: returns 403 for an evaluator posting a reply directly", async () => {
    const evaluator = await signedInStaff("Eval", "evaluator");
    const request = formRequest(evaluator.cookie, {
      _action: "decide",
      kind: "reply",
      threadId: randomUUID(),
      body: "x",
    });
    // `requireFullStaff` reads i18n context for its 403 message, so run this inside the real middleware.
    await expect(
      runWithI18n(request, (context) => decisionsAction({ request, params: {}, context } as never)),
    ).rejects.toMatchObject({ init: { status: 403 } });
  });
});

describe("shell decision count badge", () => {
  it("counts only the addressed evaluation for decisionCount=1", async () => {
    const staff = await signedInStaff();
    const other = await signedInStaff("Staff Two");
    const jobId = await seedJob([other.personId]);
    await requestEvaluation(
      getDb(),
      { organizationId },
      { personId: null },
      {
        jobId,
        requesterPersonId: other.personId,
        evaluatorPersonId: staff.personId,
        personIds: [await seedSurfacedCandidate("Taro", jobId)],
      },
    );

    const mine = payloadOf(
      await staffShellLoader({
        request: new Request("http://localhost/jobs", { headers: { cookie: staff.cookie } }),
        params: {},
        context: {},
      } as never),
    );
    expect(mine.shell.decisionCount).toBe(1);
    // Recipient routing gives Staff Two zero items because they have neither a grant nor an evaluation request.
    const theirs = payloadOf(
      await staffShellLoader({
        request: new Request("http://localhost/jobs", { headers: { cookie: other.cookie } }),
        params: {},
        context: {},
      } as never),
    );
    expect(theirs.shell.decisionCount).toBe(0);
  });
});

describe("staff action on /decisions", () => {
  it("rejects an unknown decision kind as invalid_submission", async () => {
    const staff = await signedInStaff();

    const refused = await decide(staff.cookie, {
      kind: "unknown",
      ref: randomUUID(),
    });
    expect(refused).toEqual({ refused: "invalid_submission" });
  });
});

describe("evaluator restrictions", () => {
  it("returns 403 for a direct advance request even with the link hidden", async () => {
    const owner = await signedInStaff("Owner One");
    const evaluator = await signedInStaff("Eval One", "evaluator");
    const candidate = await seedCandidate("Taro");
    const jobId = await seedJob([owner.personId]);
    const { candidacy } = await openCandidacyForTest(getDb(), { personId: candidate.id, jobId });

    // `requireFullStaff` reads i18n context for its 403 message, so run this inside the real middleware.
    const fields = {
      _action: "decide",
      kind: "advance",
      candidacyId: candidacy.id,
      to: "declined",
    };
    await expect(
      runWithI18n(formRequest(evaluator.cookie, fields), (context) =>
        decisionsAction({
          request: formRequest(evaluator.cookie, fields),
          params: {},
          context,
        } as never),
      ),
    ).rejects.toMatchObject({ init: { status: 403 } });
    // Nothing was written; the item remains in the full staff member's queue.
    const data = await loadStaffDecisions(owner.cookie);
    expect(data.entries.map((entry) => entry.ref)).toContain(candidacy.id);
  });
});

describe("details for resolved decisions", () => {
  it("shows the evaluation outcome inline without redirecting", async () => {
    const staff = await signedInStaff();
    const other = await signedInStaff("Staff Two");
    const jobId = await seedJob([other.personId]);
    const { request } = await requestEvaluation(
      getDb(),
      { organizationId },
      { personId: null },
      {
        jobId,
        requesterPersonId: other.personId,
        evaluatorPersonId: staff.personId,
        personIds: [await seedSurfacedCandidate("Taro", jobId)],
      },
    );
    await cancelEvaluationRequest(
      getDb(),
      { organizationId },
      { requestId: request.id, actorPersonId: other.personId },
    );

    const folded = payloadOf(
      await runWithI18n(
        new Request(`http://localhost/org/decisions/evaluate/${request.id}`, {
          headers: { cookie: staff.cookie },
        }),
        (context) =>
          decisionDetailLoader({
            request: new Request(`http://localhost/org/decisions/evaluate/${request.id}`, {
              headers: { cookie: staff.cookie },
            }),
            params: { kind: "evaluate", ref: request.id },
            context,
          } as never),
      ),
    ) as { view: { kind: string; fold: { state: unknown; room: { href: string } } } | null };
    expect(folded.view?.kind).toBe("fold");
    expect(folded.view?.fold.state).toEqual({
      family: "evaluation",
      status: "canceled",
      itemCount: 1,
      evaluatedCount: 0,
    });
    expect(folded.view?.fold.room.href).toBe(`/evaluation-requests/${request.id}`);
  });

  it("returns 404 for foreign or missing evaluation references", async () => {
    const staff = await signedInStaff();
    const gone = payloadOf(
      await runWithI18n(
        new Request(`http://localhost/org/decisions/evaluate/${randomUUID()}`, {
          headers: { cookie: staff.cookie },
        }),
        (context) =>
          decisionDetailLoader({
            request: new Request(`http://localhost/org/decisions/evaluate/${randomUUID()}`, {
              headers: { cookie: staff.cookie },
            }),
            params: { kind: "evaluate", ref: randomUUID() },
            context,
          } as never),
      ),
    ) as { view: unknown };
    expect(gone.view).toBeNull();
  });

  it("shows the same collapsed state, actor and candidate room link with and without _panel=1 for resolved advances", async () => {
    const staff = await signedInStaff();
    const candidate = await seedCandidate("Kanae");
    const jobId = await seedJob([staff.personId]);
    const { candidacy } = await openCandidacyForTest(getDb(), { personId: candidate.id, jobId });
    // Decide the seat: an ACTIVE candidacy with no open advance decision.
    await transitionCandidacy(getDb(), staffRecordViewer({ organizationId }), {
      candidacyId: candidacy.id,
      to: "screening_passed",
      actorToken: staff.subjectToken,
    });

    const readFold = async (search: string) =>
      payloadOf(
        await runWithI18n(
          new Request(`http://localhost/org/decisions/advance/${candidacy.id}${search}`, {
            headers: { cookie: staff.cookie },
          }),
          (context) =>
            decisionDetailLoader({
              request: new Request(
                `http://localhost/org/decisions/advance/${candidacy.id}${search}`,
                {
                  headers: { cookie: staff.cookie },
                },
              ),
              params: { kind: "advance", ref: candidacy.id },
              context,
            } as never),
        ),
      ) as {
        realm: string;
        view: {
          kind: string;
          fold: {
            state: {
              family: string;
              state: string;
              lastTransition: { toState: string; actorName: string | null } | null;
            };
            room: { href: string };
          };
        } | null;
      };

    // The standalone page answers the fold (no history redirect)…
    const bare = await readFold("");
    expect(bare.view?.kind).toBe("fold");
    expect(bare.view?.fold.state.family).toBe("candidacy");
    expect(bare.view?.fold.state.state).toBe("screening_passed");
    expect(bare.view?.fold.state.lastTransition?.toState).toBe("screening_passed");
    // The employer read resolves the actor's display name for the actor line.
    expect(bare.view?.fold.state.lastTransition?.actorName).not.toBeNull();
    expect(bare.view?.fold.room.href).toBe(`/jobs/${jobId}/pipeline/${candidacy.id}`);

    // …and the panel's fetcher read answers the SAME fold view (never a
    // redirect that would navigate the hosting list, never the 404 shape).
    const panelRead = await readFold("?_panel=1");
    expect(panelRead.realm).toBe("staff");
    expect(panelRead.view?.kind).toBe("fold");
    expect(panelRead.view?.fold.state.state).toBe("screening_passed");
  });

  it("omits the shell for staff panels only and preserves evaluator restrictions", async () => {
    const staff = await signedInStaff();
    const candidate = await seedCandidate("Panelko");
    const jobId = await seedJob([staff.personId]);
    const { candidacy } = await openCandidacyForTest(getDb(), { personId: candidate.id, jobId });

    const readDetail = async (cookie: string, search: string) =>
      payloadOf(
        await runWithI18n(
          new Request(`http://localhost/org/decisions/advance/${candidacy.id}${search}`, {
            headers: { cookie },
          }),
          (context) =>
            decisionDetailLoader({
              request: new Request(
                `http://localhost/org/decisions/advance/${candidacy.id}${search}`,
                {
                  headers: { cookie },
                },
              ),
              params: { kind: "advance", ref: candidacy.id },
              context,
            } as never),
        ),
      ) as Record<string, unknown>;

    // The panel's fetcher read renders no shell: the wire drops the three
    // shell reads' material and the metaTitle with it.
    const panelShape = await readDetail(staff.cookie, "?_panel=1");
    expect(panelShape.realm).toBe("staff");
    expect("shell" in panelShape).toBe(false);
    expect("metaTitle" in panelShape).toBe(false);
    expect("timeZone" in panelShape).toBe(true);
    expect(panelShape.isAddressee).toBe(true);
    expect((panelShape.view as { kind: string }).kind).toBe("advance");

    // The standalone page read keeps the full shape.
    const pageShape = await readDetail(staff.cookie, "");
    expect("shell" in pageShape).toBe(true);
    expect("metaTitle" in pageShape).toBe(true);
    expect((pageShape.view as { kind: string }).kind).toBe("advance");

    // The evaluator restriction survives the shell-less path: a non-evaluate
    // kind stays an indistinguishable 404-shaped view.
    const evaluator = await signedInStaff("Eval Panel", "evaluator");
    const gated = await readDetail(evaluator.cookie, "?_panel=1");
    expect(gated.view).toBeNull();
  });
});

describe("sessions absent from the roster cannot read hiring data (ADR-0185)", () => {
  const JOB_TITLE = "Founding Engineer";
  const COLLEAGUE = "Hana Colleague";
  const CANDIDATES = [
    "Ichiro Advance",
    "Jiro Schedule",
    "Saburo Reply",
    "Shiro Review",
    "Goro Candidate",
    "Rokuro Done",
  ];

  /**
   * One member with a standing decision of every kind on a job they own with
   * a colleague, and an evaluator with one request of their own.
   */
  async function seedEveryKind() {
    const member = await signedInStaff("Taro Self");
    const colleague = await signedInStaff(COLLEAGUE);
    const evaluator = await signedInStaff("Jiro Evaluator", "evaluator");
    const jobId = await seedJob([member.personId, colleague.personId]);
    const [advance, schedule, reply, evaluate, matched, settled] = await Promise.all(
      CANDIDATES.map((name) => seedCandidate(name)),
    );
    if (!advance || !schedule || !reply || !evaluate || !matched || !settled) {
      throw new Error("candidate seed failed");
    }
    const { candidacy: advanceCandidacy } = await openCandidacyForTest(getDb(), {
      personId: advance.id,
      jobId,
    });
    await seedScheduleDecision(member.subjectToken, schedule.id, jobId);
    const threadId = await seedReplyDecision(member.personId, reply.id, jobId);
    await surfaceForTest(t.db, { organizationId, personId: evaluate.id, jobId });
    const requestFor = async (evaluatorPersonId: string) =>
      (
        await requestEvaluation(
          getDb(),
          { organizationId },
          { personId: null },
          {
            jobId,
            requesterPersonId: colleague.personId,
            evaluatorPersonId,
            personIds: [evaluate.id],
          },
        )
      ).request.id;
    const memberRequestId = await requestFor(member.personId);
    const evaluatorRequestId = await requestFor(evaluator.personId);
    const cardId = first(
      await t.db
        .insert(matchCards)
        .values({
          personId: matched.id,
          jobId,
          organizationId,
          drawnAt: new Date(Date.now() - 24 * 60 * 60 * 1000),
          round: 1,
          position: 0,
        })
        .returning({ id: matchCards.id }),
    ).id;
    const { candidacy: settledCandidacy } = await openCandidacyForTest(getDb(), {
      personId: settled.id,
      jobId,
    });
    await transitionCandidacy(getDb(), staffRecordViewer({ organizationId }), {
      candidacyId: settledCandidacy.id,
      to: "screening_passed",
      actorToken: colleague.subjectToken,
    });
    const scheduleRef = (await loadStaffDecisions(member.cookie)).entries.find(
      (entry) => entry.kind === "schedule",
    )?.ref;
    if (scheduleRef === undefined) throw new Error("the schedule decision is not standing");
    return {
      member,
      evaluator,
      memberRequestId,
      evaluatorRequestId,
      /** Every reading of the detail the member holds; `matched` moves to the candidate page. */
      refs: [
        ["advance", advanceCandidacy.id],
        ["schedule", scheduleRef],
        ["reply", threadId],
        ["matched", cardId],
        // The settled advance — the fold.
        ["advance", settledCandidacy.id],
      ] as const,
    };
  }

  const deleteRosterRow = async (personId: string) => {
    await t.db
      .delete(orgMemberships)
      .where(
        and(
          eq(orgMemberships.organizationId, organizationId),
          eq(orgMemberships.personId, personId),
        ),
      );
  };

  /** One read of `/org/decisions/:kind/:ref`: its status, its payload, and where a redirect points. */
  async function readDetail(cookie: string, kind: string, ref: string, search: string) {
    const url = `http://localhost/org/decisions/${kind}/${ref}${search}`;
    try {
      const result: unknown = await runWithI18n(
        new Request(url, { headers: { cookie } }),
        (context) =>
          decisionDetailLoader({
            request: new Request(url, { headers: { cookie } }),
            params: { kind, ref },
            context,
          } as never),
      );
      const init =
        typeof result === "object" && result !== null && "init" in result
          ? (result as { init: ResponseInit | null }).init
          : null;
      return {
        status: init?.status ?? 200,
        payload: payloadOf(result) as { view: unknown },
        location: null,
      };
    } catch (thrown) {
      if (!(thrown instanceof Response)) throw thrown;
      return { status: thrown.status, payload: null, location: thrown.headers.get("Location") };
    }
  }

  const readHome = async (cookie: string) => {
    const request = new Request("http://localhost/org", { headers: { cookie } });
    return await runWithI18n(request, async (context) => ({
      refusal: getInstance(context).t("org:forbidden.notOrgMember"),
      outcome: await orgHomeLoader({ request, params: {}, context } as never).then(
        (data) => ({ data, thrown: undefined }),
        (thrown: unknown) => ({ data: undefined, thrown }),
      ),
    }));
  };

  const namesNothing = (payload: unknown) => {
    const wire = JSON.stringify(payload);
    for (const word of [JOB_TITLE, COLLEAGUE, ...CANDIDATES]) expect(wire).not.toContain(word);
  };

  it("returns 403 without jobs or colleague names for unlisted sessions on /org and shows the board to members only", async () => {
    const { member, evaluator } = await seedEveryKind();

    const asMember = await readHome(member.cookie);
    expect(asMember.outcome.data?.board?.map((job) => job.title)).toEqual([JOB_TITLE]);
    expect(JSON.stringify(asMember.outcome.data)).toContain(COLLEAGUE);
    const asEvaluator = await readHome(evaluator.cookie);
    expect(asEvaluator.outcome.data?.board).toBeNull();
    expect(asEvaluator.outcome.data?.shell.isEvaluator).toBe(true);

    await deleteRosterRow(member.personId);
    const rowless = await readHome(member.cookie);
    expect(rowless.outcome.data).toBeUndefined();
    expect(rowless.outcome.thrown).toMatchObject({
      init: { status: 403 },
      data: rowless.refusal,
    });
    namesNothing(rowless.outcome.thrown);
  });

  /** Every address of the list: the default tab, each kind's tab, and the log. */
  const LIST_READINGS = [
    "",
    "?tab=advance",
    "?tab=schedule",
    "?tab=reply",
    "?tab=evaluate",
    "?tab=matched",
    "?tab=log",
  ];

  /** One read of `/org/decisions`: its status and its payload. */
  async function readList(cookie: string, search: string) {
    const url = `http://localhost/org/decisions${search}`;
    const result: unknown = await runWithI18n(
      new Request(url, { headers: { cookie } }),
      (context) =>
        decisionsLoader({
          request: new Request(url, { headers: { cookie } }),
          params: {},
          context,
        } as never),
    );
    const init =
      typeof result === "object" && result !== null && "init" in result
        ? (result as { init: ResponseInit | null }).init
        : null;
    return {
      status: init?.status ?? 200,
      payload: payloadOf(result) as Record<string, unknown>,
    };
  }

  it("returns only a 403 message on every decisions tab for unlisted sessions, keeping five tabs for members and only evaluations without history for evaluators", async () => {
    const { member, evaluator } = await seedEveryKind();
    const refusal = await runWithI18n(new Request("http://localhost/org/decisions"), (context) =>
      Promise.resolve(getInstance(context).t("org:forbidden.notOrgMember")),
    );

    // While the rows stand, every address answers with the list — so the 403
    // below is the roster's.
    for (const search of LIST_READINGS) {
      const asMember = await readList(member.cookie, search);
      expect(asMember.status, `member ${search}`).toBe(200);
      expect(asMember.payload, `member ${search}`).toMatchObject({
        realm: "staff",
        tabs: ["schedule", "reply", "advance", "evaluate", "matched"],
        counts: { schedule: 1, reply: 1, advance: 1, evaluate: 1, matched: 1 },
        shell: { decisionCount: 5 },
      });
      expect(asMember.payload.logTotal, `member ${search}`).toBeGreaterThan(0);
      expect(JSON.stringify(asMember.payload), `member ${search}`).toContain(COLLEAGUE);

      const asEvaluator = await readList(evaluator.cookie, search);
      expect(asEvaluator.status, `evaluator ${search}`).toBe(200);
      // The evaluator's one standing kind is evaluate and the log is never
      // read for them; a kind named in the URL opens as a tab at zero.
      expect(asEvaluator.payload, `evaluator ${search}`).toMatchObject({
        realm: "staff",
        counts: { schedule: 0, reply: 0, advance: 0, evaluate: 1, matched: 0 },
        logTotal: 0,
        logEntries: [],
        railRecords: [],
        shell: { decisionCount: 1, isEvaluator: true },
      });
      const shown = asEvaluator.payload.entries as { kind: string }[];
      expect(
        shown.map((entry) => entry.kind),
        `evaluator ${search}`,
      ).toEqual(["", "?tab=evaluate", "?tab=log"].includes(search) ? ["evaluate"] : []);
    }

    for (const person of [member, evaluator]) {
      await deleteRosterRow(person.personId);
      for (const search of LIST_READINGS) {
        const rowless = await readList(person.cookie, search);
        const label = `rowless ${person.personId} ${search}`;
        expect(rowless.status, label).toBe(403);
        // The whole answer: the shell and the refusal — no count, card, record or zone.
        expect(Object.keys(rowless.payload).sort(), label).toEqual([
          "message",
          "metaTitle",
          "realm",
          "shell",
        ]);
        expect(rowless.payload, label).toMatchObject({
          realm: "staff-refused",
          message: refusal,
          shell: { decisionCount: 0 },
        });
        const { shell: _shell, ...withoutShell } = rowless.payload;
        namesNothing(withoutShell);
      }
    }
  });

  it("returns an empty 404 for every decision page and panel for unlisted sessions while evaluators can still open evaluations", async () => {
    const { member, evaluator, memberRequestId, evaluatorRequestId, refs } = await seedEveryKind();
    const readings = [...refs, ["evaluate", memberRequestId] as const].flatMap(([kind, ref]) =>
      ["", "?_panel=1"].map((search) => ({ kind, ref, search })),
    );

    // While the row stands, every reading answers — so the 404 below is the
    // roster's, not a ref that never stood.
    for (const { kind, ref, search } of readings) {
      const read = await readDetail(member.cookie, kind, ref, search);
      const label = `member ${kind}/${ref}${search}`;
      if (kind === "matched" && search === "") {
        expect(read.status, label).toBe(302);
        expect(read.location, label).toMatch(/^\/candidates\//);
      } else if (kind === "matched") {
        // A panel read has no face for the matched candidate, on any session.
        expect(read.status, label).toBe(404);
      } else {
        expect(read.status, label).toBe(200);
        expect(read.payload?.view, label).not.toBeNull();
      }
    }

    // The evaluator: the request addressed to them opens, every other kind is not found.
    for (const search of ["", "?_panel=1"]) {
      const own = await readDetail(evaluator.cookie, "evaluate", evaluatorRequestId, search);
      expect(own.status, `evaluator evaluate${search}`).toBe(200);
      expect(own.payload?.view, `evaluator evaluate${search}`).not.toBeNull();
    }
    for (const { kind, ref, search } of readings.filter((reading) => reading.kind !== "evaluate")) {
      const read = await readDetail(evaluator.cookie, kind, ref, search);
      expect(read.status, `evaluator ${kind}/${ref}${search}`).toBe(404);
      expect(read.payload?.view, `evaluator ${kind}/${ref}${search}`).toBeNull();
    }

    await deleteRosterRow(member.personId);
    for (const { kind, ref, search } of readings) {
      const read = await readDetail(member.cookie, kind, ref, search);
      const label = `rowless ${kind}/${ref}${search}`;
      expect(read.status, label).toBe(404);
      expect(read.location, label).toBeNull();
      expect(read.payload?.view, label).toBeNull();
      namesNothing(read.payload);
    }
  });

  it("an old address of the deleted kind meet answers 404, and its tab falls to the first one that stands", async () => {
    const { member, refs } = await seedEveryKind();
    for (const [kind, ref] of refs) {
      const read = await readDetail(member.cookie, "meet", ref, "");
      expect(read.status, `meet/${ref} of ${kind}`).toBe(404);
      expect(read.payload?.view, `meet/${ref} of ${kind}`).toBeNull();
    }
    const list = await loadStaffDecisions(member.cookie, "?tab=meet");
    expect(list.tab).toBe("schedule");
    expect(list.tabs).not.toContain("meet");
  });
});

describe("returning to the queue after cancellation", () => {
  it("removes confirmed slots and restores the decision on cancellation when another agreed slot remains", async () => {
    const staff = await signedInStaff();
    const candidate = await seedCandidate("Hanako");
    const jobId = await seedJob([staff.personId]);
    const seeded = await seedScheduleDecision(staff.subjectToken, candidate.id, jobId);

    const before = await loadStaffDecisions(staff.cookie);
    expect(before.entries.map((entry) => entry.kind)).toContain("schedule");

    const confirmed = await decide(staff.cookie, {
      kind: "schedule",
      scheduleOp: "confirm",
      slotId: seeded.slotIds[0] as string,
    });
    expect(confirmed).toEqual({ ok: true });
    const during = await loadStaffDecisions(staff.cookie);
    expect(during.entries.map((entry) => entry.kind)).not.toContain("schedule");
    // The decision log retains a confirmed row naming the decision maker.
    const log = await loadStaffDecisions(staff.cookie, "?tab=log");
    const record = log.logEntries.find((row) => row.recordType === "schedule");
    expect(record?.decidedByName).toBe("Staff One");

    const undone = await decide(staff.cookie, {
      kind: "schedule",
      scheduleOp: "cancel",
      slotId: seeded.slotIds[0] as string,
    });
    expect(undone).toEqual({ ok: true, interview: true });
    // The decision resurfaces because other accepted slots remain.
    const after = await loadStaffDecisions(staff.cookie);
    const resurfaced = after.entries.find((entry) => entry.kind === "schedule");
    expect(resurfaced?.ref).toBe(seeded.candidacyId);
  });
});

describe("history for confirmed slots past their start time", () => {
  it("includes the slot start time and marks started only once it has passed", async () => {
    const staff = await signedInStaff();
    const jobId = await seedJob([staff.personId]);
    const confirmedRecord = async (name: string, startsAt: Date) => {
      const candidate = await seedCandidate(name);
      const { candidacy } = await openCandidacyForTest(getDb(), {
        personId: candidate.id,
        jobId,
      });
      await transitionCandidacy(getDb(), staffRecordViewer({ organizationId }), {
        candidacyId: candidacy.id,
        to: "screening_passed",
        actorToken: staff.subjectToken,
      });
      const slot = await seedInterviewSlotForTest(
        getDb(),
        { organizationId },
        { candidacyId: candidacy.id, startsAt },
      );
      await confirmInterviewSlot(
        getDb(),
        { organizationId },
        { slotId: slot.id, actorPersonId: staff.personId },
      );
      return slot;
    };
    const startedSlot = await confirmedRecord("Hanako", new Date(Date.now() - 24 * 60 * 60 * 1000));
    const upcomingSlot = await confirmedRecord("Jiro", futureSlotStart(3));

    const log = await loadStaffDecisions(staff.cookie, "?tab=log");
    const rowOf = (ref: string) => {
      const row = log.logEntries.find((entry) => entry.ref === ref);
      if (row?.recordType !== "schedule") throw new Error("fixture broke");
      return row;
    };
    expect(rowOf(startedSlot.id).interviewStartsAt?.getTime()).toBe(startedSlot.startsAt.getTime());
    expect(rowOf(startedSlot.id).started).toBe(true);
    expect(rowOf(upcomingSlot.id).interviewStartsAt?.getTime()).toBe(
      upcomingSlot.startsAt.getTime(),
    );
    expect(rowOf(upcomingSlot.id).started).toBe(false);
  });
});

describe("numbered pages for staff", () => {
  it("reaches the five oldest replies on page six", async () => {
    const staff = await signedInStaff();
    const jobId = await seedJob([staff.personId]);
    const replies = Array.from({ length: 55 }, (_, index) => ({
      threadId: randomUUID(),
      personId: randomUUID(),
      name: `Candidate ${index}`,
    }));
    await t.db.insert(persons).values(
      replies.map(({ personId, name }) => ({
        id: personId,
        name,
        resume: { schemaVersion: CANDIDATE_PROFILE_VERSION, basics: { name } },
      })),
    );
    await t.db.insert(threads).values(
      replies.map(({ threadId }) => ({
        id: threadId,
        organizationId,
        subjectKind: "job" as const,
        subjectRef: jobId,
      })),
    );
    await t.db.insert(threadParticipants).values(
      replies.flatMap(({ threadId, personId }) => [
        { organizationId, threadId, personId, role: "candidate" as const },
        { organizationId, threadId, personId: staff.personId, role: "employer" as const },
      ]),
    );
    const now = Date.now();
    await t.db.insert(messages).values(
      replies.map(({ threadId, personId }, index) => ({
        organizationId,
        threadId,
        senderPersonId: personId,
        origin: "human" as const,
        body: "One question.",
        createdAt: new Date(now - index * 1000),
      })),
    );
    for (let page = 1; page <= 6; page++) {
      const result = await loadStaffDecisions(staff.cookie, `?tab=reply&page=${page}`);
      expect(result).toMatchObject({ page, pageCount: 6, kindTotal: 55 });
      expect(result.entries.map((entry) => entry.ref)).toEqual(
        replies.slice((page - 1) * 10, page * 10).map((row) => row.threadId),
      );
    }
  });

  it("defaults invalid logPage to the first page and clamps overflow to the last nonempty page", async () => {
    const staff = await signedInStaff();
    const dayMs = 24 * 60 * 60 * 1000;
    const ids = Array.from({ length: 65 }, () => randomUUID());
    await getDb()
      .insert(candidacyTransitions)
      .values(
        ids.map((id, index) => ({
          id,
          organizationId,
          provenance: "provided" as const,
          occurredAt: new Date(Date.now() - (index + 1) * dayMs),
          candidacyId: randomUUID(),
          subjectToken: randomUUID(),
          jobId: randomUUID(),
          fromState: "applied" as const,
          toState: "screening_passed" as const,
          actorToken: staff.subjectToken,
        })),
      );

    const garbage = await loadStaffDecisions(staff.cookie, "?tab=log&logPage=abc");
    expect(garbage.logPage).toBe(1);
    expect(garbage.logEntries).toHaveLength(10);
    expect(garbage.logTotal).toBe(65);
    expect(garbage.logPageCount).toBe(7);
    expect(garbage.logEntries.map((entry) => entry.ref)).toEqual(ids.slice(0, 10));
    for (let page = 2; page <= 7; page++) {
      const result = await loadStaffDecisions(staff.cookie, `?tab=log&logPage=${page}`);
      expect(result).toMatchObject({ logPage: page, logPageCount: 7, logTotal: 65 });
      expect(result.logEntries.map((entry) => entry.ref)).toEqual(
        ids.slice((page - 1) * 10, page * 10),
      );
      expect(result.railRecords.map((entry) => entry.ref)).toEqual(ids.slice(0, 5));
    }
    const beyond = await loadStaffDecisions(staff.cookie, "?tab=log&logPage=99");
    expect(beyond.logPage).toBe(7);
    expect(beyond.logEntries.map((entry) => entry.ref)).toEqual(ids.slice(60));

    const rail = await loadStaffDecisions(staff.cookie);
    expect(rail.railRecords).toHaveLength(5);
    expect(rail.logEntries).toEqual([]);
  });
});

describe("evaluator decisions skip history (D-191)", () => {
  it("returns an empty rail and history for evaluators despite three member entries and defaults the log tab", async () => {
    const member = await signedInStaff("Log Owner");
    const evaluator = await signedInStaff("Log Eval", "evaluator");
    const dayMs = 24 * 60 * 60 * 1000;
    await getDb()
      .insert(candidacyTransitions)
      .values(
        Array.from({ length: 3 }, (_, index) => ({
          organizationId,
          provenance: "provided" as const,
          occurredAt: new Date(Date.now() - (index + 1) * dayMs),
          candidacyId: randomUUID(),
          subjectToken: randomUUID(),
          jobId: randomUUID(),
          fromState: "applied" as const,
          toState: "screening_passed" as const,
          actorToken: member.subjectToken,
        })),
      );

    // The member's page reads the shared record surface as before (AC2); the
    // suite shares one organization, so other cases' records may sit beside.
    const memberPage = await loadStaffDecisions(member.cookie);
    expect(memberPage.shell.isEvaluator).toBe(false);
    expect(memberPage.railRecords.length).toBeGreaterThanOrEqual(3);
    expect(memberPage.logTotal).toBeGreaterThanOrEqual(3);
    const memberLog = await loadStaffDecisions(member.cookie, "?tab=log");
    expect(memberLog.tab).toBe("log");
    expect(memberLog.logEntries.length).toBeGreaterThanOrEqual(3);

    // The evaluator's page never reads it (AC1).
    const evaluatorPage = await loadStaffDecisions(evaluator.cookie);
    expect(evaluatorPage.shell.isEvaluator).toBe(true);
    expect(evaluatorPage.railRecords).toEqual([]);
    expect(evaluatorPage.logTotal).toBe(0);
    expect(evaluatorPage.logPageCount).toBe(1);
    const evaluatorLog = await loadStaffDecisions(evaluator.cookie, "?tab=log");
    expect(evaluatorLog.tab).not.toBe("log");
    expect(evaluatorLog.logEntries).toEqual([]);
    expect(evaluatorLog.logPage).toBe(1);
    expect(evaluatorLog.railRecords).toEqual([]);
  });
});

describe("recording a request for new slots", () => {
  it("removes the queued entry, records reproposed with the actor and rejects repeats with 400 no_proposed_slots", async () => {
    const staff = await signedInStaff();
    const candidate = await seedCandidate("Hanako");
    const jobId = await seedJob([staff.personId]);
    const seeded = await seedScheduleDecision(staff.subjectToken, candidate.id, jobId);

    const before = await loadStaffDecisions(staff.cookie);
    expect(before.entries.map((entry) => entry.kind)).toContain("schedule");

    const reproposed = await decide(staff.cookie, {
      kind: "schedule",
      scheduleOp: "repropose",
      candidacyId: seeded.candidacyId,
    });
    expect(reproposed).toEqual({ ok: true });

    // The queue's schedule entry is structurally gone (no accepted proposed
    // slot remains) — no extra flag needed.
    const after = await loadStaffDecisions(staff.cookie);
    expect(after.entries.map((entry) => entry.kind)).not.toContain("schedule");

    // Decision log: ONE reproposed row for the two-slot batch, actor resolved, ref = min(slot id) — and it is NOT
    // the undoable confirmed outcome.
    const log = await loadStaffDecisions(staff.cookie, "?tab=log");
    const records = log.logEntries.filter((row) => row.recordType === "schedule");
    expect(records).toHaveLength(1);
    const record = records[0];
    if (record?.recordType !== "schedule") throw new Error("fixture broke");
    expect(record.outcome).toBe("reproposed");
    expect(record.decidedByName).toBe("Staff One");
    expect(record.ref).toBe([...seeded.slotIds].sort()[0]);

    // Double submit refuses honestly — typed, zero writes, stable code.
    const again = await decide(staff.cookie, {
      kind: "schedule",
      scheduleOp: "repropose",
      candidacyId: seeded.candidacyId,
    });
    expect(again).toEqual({ refused: "no_proposed_slots" });
  });
});

describe("advancing a stalled offer or hire", () => {
  it("accepts a stalled offer and requires hireOp=register with a valid start date for conversion, returning 400 otherwise", async () => {
    const staff = await signedInStaff();
    const candidate = await seedCandidate("Taro");
    const jobId = await seedJob([staff.personId]);
    const { candidacy } = await openCandidacyForTest(getDb(), { personId: candidate.id, jobId });
    for (const to of ["screening_passed", "interviewing", "offered"] as const) {
      await transitionCandidacy(getDb(), staffRecordViewer({ organizationId }), {
        candidacyId: candidacy.id,
        to,
        actorToken: staff.subjectToken,
      });
    }
    const age = async () =>
      await t.db
        .update(candidacies)
        .set({ stateChangedAt: new Date(Date.now() - 15 * 24 * 60 * 60 * 1000) })
        .where(eq(candidacies.id, candidacy.id));
    await age();

    // The stalled offered seat reaches the owner's queue…
    const stalled = await loadStaffDecisions(staff.cookie);
    expect(
      stalled.entries.some((entry) => entry.kind === "advance" && entry.ref === candidacy.id),
    ).toBe(true);
    expect(
      await decide(staff.cookie, { kind: "advance", candidacyId: candidacy.id, to: "accepted" }),
    ).toEqual({ ok: true });

    const hireStartDate = futureSlotStart(30).toISOString().slice(0, 10);
    await age();
    expect(
      await decide(staff.cookie, {
        kind: "advance",
        hireOp: "register",
        candidacyId: candidacy.id,
        startDate: "09/01/2026",
      }),
    ).toEqual({ refused: "invalid_submission" });
    expect(
      await decide(staff.cookie, {
        kind: "advance",
        hireOp: "register",
        candidacyId: candidacy.id,
        startDate: hireStartDate,
      }),
    ).toEqual({ ok: true });
    const [converted] = await t.db
      .select()
      .from(candidacies)
      .where(eq(candidacies.id, candidacy.id));
    expect(converted?.state).toBe("converted");
    const employmentRows = await t.db.select().from(employments);
    expect(employmentRows).toHaveLength(1);
    expect(employmentRows[0]?.startDate).toBe(hireStartDate);
    // Recording the milestone empties the seat.
    const after = await loadStaffDecisions(staff.cookie);
    expect(after.entries.filter((entry) => entry.kind === "advance")).toEqual([]);
  });
});

describe("verdict data for advance cards", () => {
  /** The room's own fixture pair: an openToWork candidate × a conditioned posting. */
  const OPEN_RESUME = {
    schemaVersion: CANDIDATE_PROFILE_VERSION,
    basics: { name: "Ichika Verdict" },
    openToWork: true,
    mobility: "actively_looking",
    desiredLocations: ["JP-13"],
    desiredSalaries: [{ currency: "JPY", min: 9_000_000, max: 13_000_000, unit: "YEAR" }],
  } as const;
  const CONDITIONED_POSTING = {
    schemaVersion: JOB_POSTING_VERSION,
    title: "Platform Engineer",
    description: "Build the matching platform.",
    hiringOrganization: { name: "matchwire" },
    jobLocation: "JP-13",
    baseSalary: { currency: "JPY", min: 8_000_000, max: 14_000_000, unit: "YEAR" },
  } as const;

  async function seedResumeCandidate(resume: Record<string, unknown>): Promise<Person> {
    // Parse first: the fixture must be a real CandidateProfile — the same
    // contract the keyed fetch re-parses on the way out (ADR-0100).
    const profile = candidateProfileSchema.parse(resume);
    return first(
      await t.db
        .insert(persons)
        .values({ name: profile.basics.name ?? "", resume: profile })
        .returning(),
    );
  }

  async function seedConditionedJob(owners: string[]): Promise<string> {
    const jobId = first(
      await t.db
        .insert(jobs)
        .values({
          organizationId,
          title: CONDITIONED_POSTING.title,
          posting: CONDITIONED_POSTING,
          publishedAt: new Date(),
        })
        .returning(),
    ).id;
    await saveJobPeople(
      getDb(),
      { organizationId },
      { jobId, actorPersonId: null, people: { owners, interviewers: [] } },
    );
    return jobId;
  }

  it("matches assessCandidateAgainstPosting and its summary for a public reference without exposing raw desired fields", async () => {
    const staff = await signedInStaff();
    const candidate = await seedResumeCandidate({ ...OPEN_RESUME });
    const jobId = await seedConditionedJob([staff.personId]);
    const { candidacy } = await openCandidacyForTest(getDb(), { personId: candidate.id, jobId });

    const payload = await loadStaffDecisions(staff.cookie);
    const entry = payload.entries.find((row) => row.kind === "advance" && row.ref === candidacy.id);
    if (entry?.kind !== "advance") throw new Error("fixture broke");
    expect(entry.subject.personId).toBe(candidate.id);

    // Value identity: the SAME fold the candidate room's comparison table renders,
    // recomputed here from the seeded fixtures.
    const expected = assessCandidateAgainstPosting(
      candidateProfileSchema.parse(OPEN_RESUME),
      jobPostingSchema.parse(CONDITIONED_POSTING),
    );
    expect(payload.advanceVerdicts[candidacy.id]).toEqual({
      assessment: expected,
      reading: assessmentReading(expected),
      fit: { kind: "no_brief" },
      // The display projection — this resume carries none of it.
      profile: { label: null, work: [], skills: [] },
    });
    // A real comparison happened on this fixture — pin the verdict words so
    // the wire visibly carries verdicts, not raw values.
    expect(expected).toEqual({
      occupation: "no_condition",
      location: "inside",
      salary: "inside",
      workstyle: "no_condition",
      // CONDITIONED_POSTING declares no employmentType — the role-reversed
      // axis reads the POSTING's silence as undeclared.
      employment: "not_declared",
    });

    // Wire guard (R3): verdict words ONLY — no raw preference key ever
    // serializes out of the staff decisions loader.
    const wire = JSON.stringify(payload);
    for (const banned of [
      "desiredSalary",
      "desiredSalaries",
      "desiredLocations",
      "desiredOccupations",
      "desiredOfficeFrequency",
      "desiredEmploymentTypes",
    ]) {
      expect(wire, `wire must not carry ${banned}`).not.toContain(`"${banned}"`);
    }

    // Exposure rules (R11): the staff decision read is an intra-org operational
    // read — it records NO impressions.
    expect(await t.db.select().from(impressions)).toHaveLength(0);
  });

  it("reports reasons for private profiles or jobs but omits verdicts for stalled offer nudges", async () => {
    const staff = await signedInStaff();
    const jobId = await seedConditionedJob([staff.personId]);

    // openToWork undisclosed: the room's gate expression rules the card too.
    const closed = await seedResumeCandidate({
      ...OPEN_RESUME,
      basics: { name: "Private Verdict" },
      openToWork: false,
      mobility: "not_looking",
    });
    const closedCandidacy = (await openCandidacyForTest(getDb(), { personId: closed.id, jobId }))
      .candidacy;

    // The conversion-nudge leg (offered, stalled): ledger completion, no verdict.
    const stalled = await seedResumeCandidate({
      ...OPEN_RESUME,
      basics: { name: "Stalled Verdict" },
    });
    const stalledCandidacy = (await openCandidacyForTest(getDb(), { personId: stalled.id, jobId }))
      .candidacy;
    await transitionCandidacy(getDb(), staffRecordViewer({ organizationId }), {
      candidacyId: stalledCandidacy.id,
      to: "offered",
      actorToken: staff.subjectToken,
    });
    await t.db
      .update(candidacies)
      .set({ stateChangedAt: new Date(Date.now() - 15 * 24 * 60 * 60 * 1000) })
      .where(eq(candidacies.id, stalledCandidacy.id));

    // An unpublished posting: the room shows no `?job=` context, so the card
    // computes nothing either.
    const unpublishedJob = await seedConditionedJob([staff.personId]);
    const open = await seedResumeCandidate({ ...OPEN_RESUME, basics: { name: "Public Verdict" } });
    const unpublishedCandidacy = (
      await openCandidacyForTest(getDb(), { personId: open.id, jobId: unpublishedJob })
    ).candidacy;
    await t.db.update(jobs).set({ publishedAt: null }).where(eq(jobs.id, unpublishedJob));

    const payload = await loadStaffDecisions(staff.cookie);
    const advanceRefs = payload.entries
      .filter((row) => row.kind === "advance")
      .map((row) => row.ref);
    // All three seats reach the queue…
    expect(advanceRefs).toEqual(
      expect.arrayContaining([closedCandidacy.id, stalledCandidacy.id, unpublishedCandidacy.id]),
    );
    expect(payload.advanceVerdicts).toEqual({
      [closedCandidacy.id]: { absent: "intent_undisclosed" },
      [unpublishedCandidacy.id]: { absent: "job_gone" },
    });
    // The absence wire carries a reason word only — never verdicts, never
    // preference values.
    const absentWire = JSON.stringify(payload.advanceVerdicts);
    expect(absentWire).not.toContain("assessment");
    expect(absentWire).not.toContain("reading");
  });

  it("makes a blocked company indistinguishable from private openToWork in the verdict", async () => {
    const staff = await signedInStaff();
    const jobId = await seedConditionedJob([staff.personId]);

    // The deny-listed candidate is openToWork — only the exclusion hides it.
    const denier = await seedResumeCandidate({
      ...OPEN_RESUME,
      basics: { name: "Declined Verdict" },
    });
    const denierCandidacy = (await openCandidacyForTest(getDb(), { personId: denier.id, jobId }))
      .candidacy;
    await addCandidateRefusal(getDb(), {
      personId: denier.id,
      refusedOrgId: organizationId,
    });
    // The comparison face: openToWork off, no exclusion.
    const closed = await seedResumeCandidate({
      ...OPEN_RESUME,
      basics: { name: "Control Verdict" },
      openToWork: false,
      mobility: "not_looking",
    });
    const closedCandidacy = (await openCandidacyForTest(getDb(), { personId: closed.id, jobId }))
      .candidacy;

    const payload = await loadStaffDecisions(staff.cookie);
    // AC1c: the denied seat wears the matchClosed wording; AC3b: byte-equal
    // to the openToWork-off absence — same reason word, same key set.
    expect(payload.advanceVerdicts[denierCandidacy.id]).toEqual({
      absent: "intent_undisclosed",
    });
    expect(payload.advanceVerdicts[denierCandidacy.id]).toEqual(
      payload.advanceVerdicts[closedCandidacy.id],
    );
    // …and the seat itself stays in the queue (row selection untouched).
    expect(
      payload.entries.some((row) => row.kind === "advance" && row.ref === denierCandidacy.id),
    ).toBe(true);
  });

  describe("card projections and verdict summaries", () => {
    it("R1: displays the saved fit report as a ready summary with rows matching the same folded input", async () => {
      const staff = await signedInStaff();
      const candidate = await seedResumeCandidate({
        ...OPEN_RESUME,
        basics: { name: "Kazuha Summary" },
      });
      const jobId = await seedConditionedJob([staff.personId]);
      const { candidacy } = await openCandidacyForTest(getDb(), { personId: candidate.id, jobId });
      await upsertJobBriefCriteria(
        getDb(),
        { organizationId },
        {
          jobId,
          briefVersion: 1,
          payload: {
            criteria: [
              { id: "c1", kind: "meet", text: "Practical payments experience" },
              { id: "c2", kind: "decline", text: "Consistently declines night shifts" },
            ],
          },
          inputDigest: "digest-1",
          modelId: "test-model",
        },
      );
      await upsertJobFitReport(
        getDb(),
        { organizationId },
        {
          jobId,
          personId: candidate.id,
          payload: {
            briefVersion: 1,
            profileVersion: null,
            // The candidate here holds no grant toward the organization, so
            // staff can see only anonymous data at this stage.
            // A report stamped `full` would show “Preparing” instead.
            disclosureLevel: "anonymous",
            judgments: [
              {
                criterionId: "c1",
                verdict: "supports",
                evidence: { text: "Led payment infrastructure renewal" },
              },
              { criterionId: "c2", verdict: "unknown", evidence: null },
            ],
            reading: "even",
          },
          inputDigest: "digest-1",
          modelId: "test-model",
        },
      );

      const payload = await loadStaffDecisions(staff.cookie);
      const verdict = payload.advanceVerdicts[candidacy.id];
      if (verdict === undefined || verdict.absent !== undefined) throw new Error("fixture broke");
      if (verdict.fit.kind !== "ready") throw new Error(`expected ready, got ${verdict.fit.kind}`);
      // assessment summary: criterion, result and rationale, supports first (the stored order fold).
      expect(verdict.fit.fit.judgments).toEqual([
        {
          id: "c1",
          kind: "meet",
          text: "Practical payments experience",
          verdict: "supports",
          evidence: "Led payment infrastructure renewal",
        },
        {
          id: "c2",
          kind: "decline",
          text: "Consistently declines night shifts",
          verdict: "unknown",
          evidence: null,
        },
      ]);
      // R1: the existing decision-fit-line values derive from the SAME material.
      expect(fitLineOf(verdict.fit)).toEqual({ reading: "even", supports: 1, unknown: 1 });
      // Base row data pins the stored versions.
      expect(verdict.fit.fit.briefVersion).toBe(1);
      expect(verdict.fit.fit.profileVersion).toBeNull();
    });

    it("R2: exposes only label, work rows and skill names, excluding summary, highlights and raw desired fields", async () => {
      const staff = await signedInStaff();
      const candidate = await seedResumeCandidate({
        ...OPEN_RESUME,
        basics: {
          name: "Mina Projection",
          label: "Payments platform backend engineer",
          summary: "Ten years of server-side work.",
        },
        work: [
          {
            name: "ACME Corp",
            position: "Backend Engineer",
            startDate: "2019-04",
            endDate: "2023-03",
            summary: "Payments team lead",
            highlights: ["Payment infrastructure renewal"],
          },
          { name: "Beta Inc", position: "SRE", startDate: "2023-04" },
        ],
        skills: [{ name: "TypeScript", keywords: ["Node.js"] }, { name: "PostgreSQL" }],
      });
      const jobId = await seedConditionedJob([staff.personId]);
      const { candidacy } = await openCandidacyForTest(getDb(), { personId: candidate.id, jobId });

      const payload = await loadStaffDecisions(staff.cookie);
      const verdict = payload.advanceVerdicts[candidacy.id];
      if (verdict === undefined || verdict.absent !== undefined) throw new Error("fixture broke");
      expect(verdict.profile).toEqual({
        label: "Payments platform backend engineer",
        work: [
          {
            position: "Backend Engineer",
            organization: "ACME Corp",
            startDate: "2019-04",
            endDate: "2023-03",
          },
          { position: "SRE", organization: "Beta Inc", startDate: "2023-04", endDate: null },
        ],
        skills: ["TypeScript", "PostgreSQL"],
      });
      // Type test (key ratchet): the wire types carry EXACTLY these display
      // fields — widening either type fails this compilation.
      const profileKeys: Record<keyof AdvanceVerdictProfile, true> = {
        label: true,
        work: true,
        skills: true,
      };
      const workRowKeys: Record<keyof AdvanceVerdictWorkRow, true> = {
        position: true,
        organization: true,
        startDate: true,
        endDate: true,
      };
      expect(Object.keys(verdict.profile).sort()).toEqual(Object.keys(profileKeys).sort());
      expect(Object.keys(verdict.profile.work[0] ?? {}).sort()).toEqual(
        Object.keys(workRowKeys).sort(),
      );
      // Wire guard: raw profile material never serializes out of the loader.
      const wire = JSON.stringify(payload.advanceVerdicts);
      for (const banned of [
        "summary",
        "highlights",
        "keywords",
        "desiredSalary",
        "desiredLocations",
        "desiredOccupations",
        "openToWork",
        "mobility",
        "preferences",
      ]) {
        expect(wire, `wire must not carry ${banned}`).not.toContain(`"${banned}"`);
      }
    });
  });
});

describe("decline reason validation", () => {
  async function seedAppliedCandidacy(ownerPersonId: string) {
    const candidate = await seedCandidate("Decline target");
    const jobId = await seedJob([ownerPersonId]);
    const { candidacy } = await openCandidacyForTest(getDb(), { personId: candidate.id, jobId });
    return { candidacy, jobId, candidate };
  }

  async function declineRows() {
    return await t.db.select().from(matchDeclines);
  }

  it("rejects missing kind, blank company_unfit note and missing timing resumeAt with 400 and no writes", async () => {
    const staff = await signedInStaff();
    const { candidacy } = await seedAppliedCandidacy(staff.personId);
    const base = { kind: "advance", candidacyId: candidacy.id, to: "declined" };

    expect(await decide(staff.cookie, base)).toEqual({ refused: "decline_reason_required" });
    expect(await decide(staff.cookie, { ...base, declineKind: "company_unfit" })).toEqual({
      refused: "decline_note_required",
    });
    expect(
      await decide(staff.cookie, { ...base, declineKind: "company_unfit", declineNote: "   " }),
    ).toEqual({ refused: "decline_note_required" });
    expect(await decide(staff.cookie, { ...base, declineKind: "timing_not_now" })).toEqual({
      refused: "decline_resume_at_required",
    });
    // Malformed date and an unknown kind both fail the schema parse.
    expect(
      await decide(staff.cookie, {
        ...base,
        declineKind: "timing_not_now",
        declineResumeAt: "09/01/2026",
      }),
    ).toEqual({ refused: "invalid_submission" });
    expect(await decide(staff.cookie, { ...base, declineKind: "unknown_kind" })).toEqual({
      refused: "invalid_submission",
    });
    // A resume date on a non-timing kind is never silently ignored.
    expect(
      await decide(staff.cookie, {
        ...base,
        declineKind: "requirements_unmet",
        declineResumeAt: futureSlotStart(60).toISOString().slice(0, 10),
      }),
    ).toEqual({ refused: "invalid_submission" });
    // Decline fields on a NON-declining advance are a caller bug.
    expect(
      await decide(staff.cookie, {
        kind: "advance",
        candidacyId: candidacy.id,
        to: "screening_passed",
        declineKind: "requirements_unmet",
      }),
    ).toEqual({ refused: "invalid_submission" });
    // The verdict arm enforces the same wall before any read.
    expect(
      await decide(staff.cookie, {
        kind: "advance",
        verdictOp: "record",
        slotId: randomUUID(),
        verdict: "declined",
      }),
    ).toEqual({ refused: "decline_reason_required" });

    // Nothing moved, nothing was recorded.
    const [row] = await t.db.select().from(candidacies).where(eq(candidacies.id, candidacy.id));
    expect(row?.state).toBe("applied");
    expect(await declineRows()).toHaveLength(0);
  });

  it("records a transition and suppression for schedule/decline with a reason and applies advance validation without one", async () => {
    const staff = await signedInStaff();
    const { candidacy } = await seedAppliedCandidacy(staff.personId);
    const base = { kind: "schedule", scheduleOp: "decline", candidacyId: candidacy.id };

    expect(await decide(staff.cookie, base)).toEqual({ refused: "decline_reason_required" });
    expect(await decide(staff.cookie, { ...base, declineKind: "company_unfit" })).toEqual({
      refused: "decline_note_required",
    });
    expect(await decide(staff.cookie, { ...base, declineKind: "timing_not_now" })).toEqual({
      refused: "decline_resume_at_required",
    });
    const [untouched] = await t.db
      .select()
      .from(candidacies)
      .where(eq(candidacies.id, candidacy.id));
    expect(untouched?.state).toBe("applied");
    expect(await declineRows()).toHaveLength(0);

    expect(
      await decide(staff.cookie, {
        ...base,
        declineKind: "requirements_unmet",
        declineNote: "Does not meet the requirements",
      }),
    ).toEqual({ ok: true });
    const [declined] = await t.db
      .select()
      .from(candidacies)
      .where(eq(candidacies.id, candidacy.id));
    expect(declined?.state).toBe("declined");
    expect((await declineRows()).map((row) => row.kind)).toEqual(["requirements_unmet"]);
  });

  it("stores the transition and suppression together for every valid reason", async () => {
    const staff = await signedInStaff();

    const company = await seedAppliedCandidacy(staff.personId);
    expect(
      await decide(staff.cookie, {
        kind: "advance",
        candidacyId: company.candidacy.id,
        to: "declined",
        declineKind: "company_unfit",
        declineNote: "A poor culture fit",
      }),
    ).toEqual({ ok: true });

    const requirements = await seedAppliedCandidacy(staff.personId);
    expect(
      await decide(staff.cookie, {
        kind: "advance",
        candidacyId: requirements.candidacy.id,
        to: "declined",
        declineKind: "requirements_unmet",
      }),
    ).toEqual({ ok: true });

    const timing = await seedAppliedCandidacy(staff.personId);
    expect(
      await decide(staff.cookie, {
        kind: "advance",
        candidacyId: timing.candidacy.id,
        to: "declined",
        declineKind: "timing_not_now",
        // resumeAt is clock-compared (`resumeAt > now()`), so derive it.
        declineResumeAt: futureSlotStart(60).toISOString().slice(0, 10),
      }),
    ).toEqual({ ok: true });

    const rows = await declineRows();
    expect(rows).toHaveLength(3);
    const byKind = new Map(rows.map((row) => [row.kind, row]));
    expect(byKind.get("company_unfit")).toMatchObject({
      note: "A poor culture fit",
      decidedBy: staff.personId,
    });
    expect(byKind.get("requirements_unmet")?.note).toBeNull();
    expect(byKind.get("timing_not_now")?.resumeAt).toBeInstanceOf(Date);
    for (const candidacyId of [
      company.candidacy.id,
      requirements.candidacy.id,
      timing.candidacy.id,
    ]) {
      const [row] = await t.db.select().from(candidacies).where(eq(candidacies.id, candidacyId));
      expect(row?.state).toBe("declined");
    }
  });
});

describe("selects the hiring side by path on /org/decisions", () => {
  interface Answer {
    status: number;
    location: string | null;
    payload: Record<string, unknown> | null;
  }
  const REFUSED: Answer = {
    status: 400,
    location: null,
    payload: { refused: "invalid_submission" },
  };

  /** One loader/action outcome, flattened: a redirect, a `data()` envelope, or a bare payload. */
  async function answerOf(run: () => Promise<unknown>): Promise<Answer> {
    let result: unknown;
    try {
      result = await run();
    } catch (thrown) {
      if (!(thrown instanceof Response)) throw thrown;
      result = thrown;
    }
    if (result instanceof Response) {
      return { status: result.status, location: result.headers.get("location"), payload: null };
    }
    const status = (result as { init?: { status?: number } | null }).init?.status ?? 200;
    return { status, location: null, payload: payloadOf(result) as Record<string, unknown> };
  }

  const request = (path: string, cookie: string | null, fields?: Record<string, string>) => {
    const headers: Record<string, string> = cookie === null ? {} : { cookie };
    if (fields === undefined) return new Request(`http://localhost${path}`, { headers });
    const body = new FormData();
    for (const [key, value] of Object.entries(fields)) body.set(key, value);
    return new Request(`http://localhost${path}`, { method: "POST", body, headers });
  };
  const loadList = (path: string, cookie: string | null) =>
    answerOf(() =>
      runWithI18n(request(path, cookie), (context) =>
        decisionsLoader({ request: request(path, cookie), params: {}, context } as never),
      ),
    );
  const loadDetail = (path: string, cookie: string | null, ref: string) =>
    answerOf(() =>
      runWithI18n(request(path, cookie), (context) =>
        decisionDetailLoader({
          request: request(path, cookie),
          params: { kind: "advance", ref },
          context,
        } as never),
      ),
    );
  const postList = (path: string, cookie: string, fields: Record<string, string>) =>
    answerOf(() =>
      runWithI18n(request(path, cookie, fields), (context) =>
        decisionsAction({ request: request(path, cookie, fields), params: {}, context } as never),
      ),
    );

  async function signedInCandidate(): Promise<{ cookie: string; personId: string }> {
    const email = `cand-${randomUUID()}@example.com`;
    const result = await signUpCandidate(new Request("http://localhost/signin"), {
      email,
      password: "correct horse battery",
    });
    const hasSignUpFailed = !("ok" in result && result.ok);
    if (hasSignUpFailed) throw new Error("sign-up failed");
    const [person] = await t.db.select().from(persons).where(eq(persons.email, email));
    if (person === undefined) throw new Error("sign-up anchored no person");
    await t.db.update(persons).set({ onboardedAt: new Date() }).where(eq(persons.id, person.id));
    return { cookie: cookieOf(result.headers), personId: person.id };
  }

  it("uses employer lists and details under /org/decisions despite realm or data requests and candidate views under /decisions with both sessions", async () => {
    const staff = await signedInStaff();
    const both = `${staff.cookie}; ${(await signedInCandidate()).cookie}`;
    const jobId = await seedJob([staff.personId]);
    const { candidacy } = await openCandidacyForTest(getDb(), {
      personId: (await seedCandidate("Hana Candidate")).id,
      jobId,
    });

    for (const path of [
      "/org/decisions",
      "/org/decisions?realm=candidate",
      "/org/decisions.data?_routes=routes%2Forg-decisions",
      "/org/decisions.data?realm=candidate&_routes=routes%2Forg-decisions",
    ]) {
      expect((await loadList(path, both)).payload?.realm, path).toBe("staff");
    }
    const detail = `/org/decisions/advance/${candidacy.id}`;
    for (const path of [
      detail,
      `${detail}?realm=candidate`,
      `${detail}.data?_panel=1&_routes=routes%2Forg-decision-detail`,
      `${detail}.data?_panel=1&realm=candidate&_routes=routes%2Forg-decision-detail`,
    ]) {
      const answer = await loadDetail(path, both, candidacy.id);
      expect(answer.payload?.realm, path).toBe("staff");
      expect((answer.payload?.view as { kind: string } | undefined)?.kind, path).toBe("advance");
    }

    // `/decisions` is the candidate arm by path: the staff session riding along changes nothing.
    for (const path of ["/decisions", "/decisions.data?_routes=routes%2Fdecisions"]) {
      expect((await loadList(path, both)).payload?.realm, path).toBe("candidate");
    }
    // A staff kind has no candidate seat: the candidate arm's 404 shape, never the staff detail.
    const staffKindOnCandidatePath = await loadDetail(
      `/decisions/advance/${candidacy.id}`,
      both,
      candidacy.id,
    );
    expect(staffKindOnCandidatePath.status).toBe(404);
    expect(staffKindOnCandidatePath.payload?.realm).toBe("candidate");
  });

  it("redirects staff-only requests including POST to /org/decisions with 302 no-store and preserves queries except .data and _routes", async () => {
    const staff = await signedInStaff();
    const ref = randomUUID();
    const sent = async (run: () => Promise<unknown>): Promise<Response> => {
      try {
        await run();
      } catch (thrown) {
        if (thrown instanceof Response) return thrown;
        throw thrown;
      }
      throw new Error("expected a redirect");
    };
    const list = (path: string, fields?: Record<string, string>) =>
      sent(() =>
        runWithI18n(
          request(path, staff.cookie, fields),
          (context): Promise<unknown> =>
            (fields === undefined ? decisionsLoader : decisionsAction)({
              request: request(path, staff.cookie, fields),
              params: {},
              context,
            } as never),
        ),
      );
    const detail = (path: string, fields?: Record<string, string>) =>
      sent(() =>
        runWithI18n(
          request(path, staff.cookie, fields),
          (context): Promise<unknown> =>
            (fields === undefined ? decisionDetailLoader : decisionDetailAction)({
              request: request(path, staff.cookie, fields),
              params: { kind: "advance", ref },
              context,
            } as never),
        ),
      );
    const decideFields = { _action: "decide", kind: "schedule" };
    const cases: [Promise<Response>, string][] = [
      [list("/decisions"), "/org/decisions"],
      [list("/decisions?tab=log"), "/org/decisions?tab=log"],
      [
        list("/decisions.data?tab=log&_routes=routes%2Fdecisions&page=2"),
        "/org/decisions?tab=log&page=2",
      ],
      [list("/decisions?tab=log", decideFields), "/org/decisions?tab=log"],
      [list("/decisions.data", decideFields), "/org/decisions"],
      [detail(`/decisions/advance/${ref}`), `/org/decisions/advance/${ref}`],
      [
        detail(`/decisions/advance/${ref}.data?_panel=1&_routes=routes%2Fdecision-detail`),
        `/org/decisions/advance/${ref}?_panel=1`,
      ],
      [detail(`/decisions/advance/${ref}`, { _action: "x" }), `/org/decisions/advance/${ref}`],
    ];
    for (const [pending, location] of cases) {
      const response = await pending;
      expect(response.status, location).toBe(302);
      expect(response.headers.get("location")).toBe(location);
      expect(response.headers.get("cache-control"), location).toBe("no-store");
    }
  });

  it("strips only realm via 301 without no-store for every session, including POST and data requests", async () => {
    const staff = await signedInStaff();
    const candidate = await signedInCandidate();
    const ref = randomUUID();
    const moved = async (run: () => Promise<unknown>): Promise<Response> => {
      try {
        await run();
      } catch (thrown) {
        if (thrown instanceof Response) return thrown;
        throw thrown;
      }
      throw new Error("expected a redirect");
    };
    const list = (path: string, cookie: string | null, fields?: Record<string, string>) =>
      moved(() =>
        runWithI18n(
          request(path, cookie, fields),
          (context): Promise<unknown> =>
            (fields === undefined ? decisionsLoader : decisionsAction)({
              request: request(path, cookie, fields),
              params: {},
              context,
            } as never),
        ),
      );
    const detail = (path: string, cookie: string | null, fields?: Record<string, string>) =>
      moved(() =>
        runWithI18n(
          request(path, cookie, fields),
          (context): Promise<unknown> =>
            (fields === undefined ? decisionDetailLoader : decisionDetailAction)({
              request: request(path, cookie, fields),
              params: { kind: "slot", ref },
              context,
            } as never),
        ),
      );
    const seat = `/decisions/slot/${ref}`;
    const decideFields = { _action: "decide", kind: "slot" };
    for (const cookie of [
      null,
      candidate.cookie,
      staff.cookie,
      `${staff.cookie}; ${candidate.cookie}`,
    ]) {
      const cases: [Promise<Response>, string][] = [
        [list("/decisions?realm=candidate", cookie), "/decisions"],
        [list("/decisions?realm=candidate&tab=match", cookie), "/decisions?tab=match"],
        [list("/decisions?a=1&realm=staff&panel=x", cookie), "/decisions?a=1&panel=x"],
        [
          list("/decisions.data?realm=candidate&tab=match&_routes=routes%2Fdecisions", cookie),
          "/decisions?tab=match",
        ],
        [
          list("/decisions?realm=candidate&tab=match", cookie, decideFields),
          "/decisions?tab=match",
        ],
        [detail(`${seat}?realm=candidate&_panel=1`, cookie), `${seat}?_panel=1`],
        [
          detail(`${seat}.data?realm=candidate&_panel=1&_routes=routes%2Fdecision-detail`, cookie),
          `${seat}?_panel=1`,
        ],
        [detail(`${seat}?realm=candidate`, cookie, { _action: "x" }), seat],
      ];
      for (const [pending, location] of cases) {
        const response = await pending;
        expect(response.status, location).toBe(301);
        expect(response.headers.get("location")).toBe(location);
        expect(response.headers.get("cache-control"), location).toBeNull();
      }
    }
  });

  it("sends candidate-only and anonymous sessions to staff sign-in with a document returnTo excluding .data and _routes", async () => {
    const ref = randomUUID();
    const detail = `/org/decisions/advance/${ref}`;
    for (const cookie of [(await signedInCandidate()).cookie, null]) {
      for (const path of ["/org/decisions", "/org/decisions.data?_routes=routes%2Forg-decisions"]) {
        expect((await loadList(path, cookie)).location, path).toBe(
          "/org/signin?returnTo=%2Forg%2Fdecisions",
        );
      }
      expect((await loadDetail(detail, cookie, ref)).location).toBe(
        `/org/signin?returnTo=${encodeURIComponent(detail)}`,
      );
      const wire = await loadDetail(
        `${detail}.data?_panel=1&_routes=routes%2Forg-decision-detail`,
        cookie,
        ref,
      );
      expect(wire.location?.startsWith("/org/signin?returnTo=")).toBe(true);
      expect(decodeURIComponent(wire.location ?? "")).not.toMatch(/\.data|_routes/);
    }
    // Today's `/decisions` sends the signed-out person to the CANDIDATE gate — the path changed the answer.
    expect((await loadList("/decisions", null)).location).toBe("/signin?returnTo=%2Fdecisions");
  });

  it("leaves onboarding, password reset and 2FA checks to the redirect destination", async () => {
    const staff = await signedInStaff();
    const moved = { status: 302, location: "/org/decisions", payload: null };
    // Un-onboarded: `/org/decisions` owns no first-run gate and answers the staff list.
    await t.db.update(orgMemberships).set({ onboardedAt: null });
    expect((await loadList("/org/decisions", staff.cookie)).payload?.realm).toBe("staff");
    expect(await loadList("/decisions", staff.cookie)).toEqual(moved);

    await t.db.update(staffAuthUsers).set({ requirePasswordChange: true });
    expect((await loadList("/org/decisions", staff.cookie)).location).toBe(
      "/org/onboarding?returnTo=%2Forg%2Fdecisions",
    );
    expect(await loadList("/decisions", staff.cookie)).toEqual(moved);
    await t.db.update(staffAuthUsers).set({ requirePasswordChange: false });

    await t.db.update(organizations).set({ requireStaffTwoFactor: true });
    expect((await loadList("/org/decisions", staff.cookie)).location).toBe(
      "/org/onboarding?returnTo=%2Forg%2Fdecisions",
    );
    expect(await loadList("/decisions", staff.cookie)).toEqual(moved);
    // The write gate holds on the staff path: the pending-2FA member decides nothing.
    const write = await postList("/org/decisions", staff.cookie, {
      _action: "decide",
      kind: "schedule",
    });
    expect(write.location?.startsWith("/org/onboarding")).toBe(true);
    // …and `/decisions` hands the same POST over without running the gate itself.
    expect(
      await postList("/decisions", staff.cookie, { _action: "decide", kind: "schedule" }),
    ).toEqual(moved);

    // Both sessions: `/decisions` is the candidate's gate even for Polish — the pending-2FA staff
    // session is never consulted, so the unknown field is the candidate seam's own 400.
    const both = `${staff.cookie}; ${(await signedInCandidate()).cookie}`;
    const rewrite = {
      _action: "rewrite-field",
      kind: "beautify",
      field: "no.such.field",
      text: "x",
    };
    expect((await postList("/decisions", both, rewrite)).status).toBe(400);
    expect(
      (await postList("/org/decisions", both, rewrite)).location?.startsWith("/org/onboarding"),
    ).toBe(true);
  });

  it("accepts staff decisions and returns 400 without writes for candidate decisions, redrafts and detail posts", async () => {
    const owner = await signedInStaff("Owner");
    const candidate = await signedInCandidate();
    const jobId = await seedJob([owner.personId]);
    const { slotIds } = await seedScheduleDecision(owner.subjectToken, candidate.personId, jobId);
    const [confirmSlot, chooseSlot] = slotIds as [string, string];
    const slotOf = async (id: string) =>
      (await t.db.select().from(interviewSlots).where(eq(interviewSlots.id, id)))[0];

    // The candidate realm's verbs are refused on the staff path, whoever asks.
    const choose = {
      _action: "decide",
      kind: "slot",
      slotOp: "respond",
      respondSlotId: chooseSlot,
      response: "declined",
    };
    for (const path of ["/org/decisions", "/org/decisions?realm=candidate"]) {
      expect(await postList(path, candidate.cookie, choose), path).toEqual(REFUSED);
    }
    expect(
      await postList("/org/decisions", candidate.cookie, { _action: "redraft", jobId }),
    ).toEqual(REFUSED);
    expect((await slotOf(chooseSlot))?.candidateResponse).toBe("accepted");
    // …and the same POST on the candidate path is the candidate's own decision.
    expect((await postList("/decisions", candidate.cookie, choose)).payload).toEqual({ ok: true });
    expect((await slotOf(chooseSlot))?.candidateResponse).toBe("declined");

    const detailPost = (path: string, kind: string, ref: string, op: string) =>
      answerOf(() =>
        decisionDetailAction({
          request: request(path, candidate.cookie, { _action: op }),
          params: { kind, ref },
          context: new RouterContextProvider(),
        } as never),
      );
    expect(
      await detailPost("/org/decisions/frame/salary", "frame", "salary", "frame-dismiss"),
    ).toEqual(REFUSED);
    expect(
      await detailPost("/org/decisions/fact/some-ref", "fact", "some-ref", "fact-later"),
    ).toEqual(REFUSED);
    expect(
      (await detailPost("/decisions/frame/salary", "frame", "salary", "frame-dismiss")).status,
    ).toBe(302);

    // Both sessions ride along: the path, not the cookie jar, picks the arm. A staff kind on
    // `/decisions` is outside the candidate vocabulary — refused, and the staff writer never runs.
    const both = `${owner.cookie}; ${candidate.cookie}`;
    const confirm = {
      _action: "decide",
      kind: "schedule",
      scheduleOp: "confirm",
      slotId: confirmSlot,
    };
    expect(await postList("/decisions", both, confirm)).toEqual(REFUSED);
    expect((await slotOf(confirmSlot))?.confirmedAt).toBeNull();
    const confirmed = await postList("/org/decisions", both, confirm);
    expect(confirmed).toEqual({ status: 200, location: null, payload: { ok: true } });
    expect((await slotOf(confirmSlot))?.confirmedAt).not.toBeNull();
  });
});

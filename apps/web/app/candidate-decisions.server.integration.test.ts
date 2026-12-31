import { randomUUID } from "node:crypto";
import {
  closeDb,
  confirmInterviewSlot,
  disclosureEvents,
  impressions,
  interviewSlots,
  jobs,
  openThread,
  organizations,
  orgMemberships,
  persons,
  postMessage,
  proposeInterviewSlot,
  recordInterest,
} from "@matchwire/db";
import {
  createTestDb,
  first,
  type TestDb,
  truncateAll,
  openCandidacyForTest,
} from "@matchwire/db/testing";
import {
  OPEN_THREAD_INPUT_VERSION,
  POST_MESSAGE_INPUT_VERSION,
  CANDIDATE_PROFILE_VERSION,
  JOB_POSTING_VERSION,
} from "@matchwire/schema";
import { eq } from "drizzle-orm";
import { RouterContextProvider } from "react-router";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { signUpCandidate } from "./auth/candidate-actions.server";
import { i18nextMiddleware } from "./i18n/i18next.server";
import { loader as decisionDetailLoader } from "./routes/decision-detail";
import { cancelInterviewForPerson } from "./applications.server";
import {
  decideCandidateDecision,
  listOwnDecidedRecordsPage,
  listOwnDecisionsPage,
  listOwnDecisionsTop,
} from "./decisions.server";

/**
 * Decision-kind dispatch maps each queue entry to its existing domain verb.
 * The suite verifies real state changes, stable refusals with zero writes,
 * and session-scoped read mappers through the shared ADR-0056 database
 * harness. Undo by re-responding (latest wins) is packages/db's
 * interview-slots test and the decisions-routes slot test.
 */

let t: TestDb;
let previousUrl: string | undefined;
let organizationId: string;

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
    await t.db.insert(organizations).values({ name: "organization A" }).returning(),
  ).id;
});

/** Sign up a fresh candidate; return their session Request + person identity. */
async function signedInCandidate(): Promise<{
  request: () => Request;
  cookie: string;
  personId: string;
  subjectToken: string;
}> {
  const email = `cand-${randomUUID()}@example.com`;
  const result = await signUpCandidate(
    new Request("http://localhost/signin", { headers: { "accept-language": "en" } }),
    { email, password: "correct horse battery" },
  );
  const hasSignUpFailed = !("ok" in result && result.ok);
  if (hasSignUpFailed) throw new Error("sign-up failed");
  const cookie = result.headers
    .getSetCookie()
    .map((value) => value.split(";")[0])
    .join("; ");
  const rows = await t.db.select().from(persons).where(eq(persons.email, email));
  const person = rows.at(-1);
  if (person === undefined) throw new Error("sign-up anchored no person");
  return {
    request: () => new Request("http://localhost/decisions", { headers: { cookie } }),
    cookie,
    personId: person.id,
    subjectToken: person.subjectToken,
  };
}

async function seedJob(): Promise<string> {
  const title = "Founding Engineer";
  return first(
    await t.db
      .insert(jobs)
      .values({
        organizationId,
        title,
        posting: {
          schemaVersion: JOB_POSTING_VERSION,
          title,
          description: "Build the marketplace.",
          hiringOrganization: { name: "matchwire" },
        },
        publishedAt: new Date(),
      })
      .returning(),
  ).id;
}

/** A second person (the employer participant / the neighbour whose material must refuse). */
async function seedPerson(name: string) {
  return first(
    await t.db
      .insert(persons)
      .values({
        name,
        resume: { schemaVersion: CANDIDATE_PROFILE_VERSION, basics: { name } },
      })
      .returning(),
  );
}

/** An unresponded proposed slot on the person's own fresh candidacy. */
async function seedOwnSlot(personId: string): Promise<{ slotId: string; candidacyId: string }> {
  const jobId = await seedJob();
  const { candidacy } = await openCandidacyForTest(t.db, { personId, jobId });
  const slot = await proposeInterviewSlot(
    t.db,
    { organizationId },
    {
      candidacyId: candidacy.id,
      // Keep the slot future-relative because freshness compares with real `now()`.
      startsAt: new Date(Date.now() + 14 * 24 * 60 * 60 * 1000),
    },
  );
  return { slotId: slot.id, candidacyId: candidacy.id };
}

/** An untriaged received scout for the person. */
async function seedOwnConversation(personId: string): Promise<{ threadId: string; jobId: string }> {
  const employer = await seedPerson("Hana Recruiter");
  // The seated staff member holds the company's voice as an admin.
  await t.db
    .insert(orgMemberships)
    .values({ organizationId, personId: employer.id, role: "admin" });
  const jobId = await seedJob();
  const thread = await openThread(t.db, {
    schemaVersion: OPEN_THREAD_INPUT_VERSION,
    organizationId,
    subject: { kind: "job", ref: jobId },
    participants: [
      { personId, role: "candidate" },
      { personId: employer.id, role: "employer" },
    ],
  });
  await postMessage(
    t.db,
    {
      schemaVersion: POST_MESSAGE_INPUT_VERSION,
      threadId: thread.id,
      senderPersonId: employer.id,
      body: "I saw your profile and wanted to get in touch.",
    },
    "employer",
  );
  return { threadId: thread.id, jobId };
}

describe("decideCandidateDecision — slot", () => {
  it("refuses someone else's slot with the stable slot_not_found and writes nothing", async () => {
    const session = await signedInCandidate();
    const neighbour = await seedPerson("Colleague");
    const { slotId } = await seedOwnSlot(neighbour.id);

    expect(
      await decideCandidateDecision(session.request(), {
        kind: "slot",
        slotId,
        response: "accepted",
      }),
    ).toEqual({ refused: "slot_not_found" });
    const [slot] = await t.db.select().from(interviewSlots).where(eq(interviewSlots.id, slotId));
    expect(slot?.candidateResponse).toBeNull();
  });
});

describe("decideCandidateDecision — interviewCancel (D-139)", () => {
  it("cancels the person's own confirmed interview with who and when, the words on the row, and one conversion attempt on the spend ledger; without words nothing is read", async () => {
    const session = await signedInCandidate();
    const { slotId } = await seedOwnSlot(session.personId);
    await confirmInterviewSlot(t.db, { organizationId }, { slotId });
    const lanes: string[] = [];
    const spend = async <T>(lane: string, fn: () => Promise<T>): Promise<T> => {
      lanes.push(lane);
      return await fn();
    };
    expect(
      await cancelInterviewForPerson(
        { personId: session.personId, slotId, availabilityNote: "  Weekdays after 7 pm  " },
        { spend },
      ),
    ).toEqual({ ok: true });
    const [slot] = await t.db.select().from(interviewSlots).where(eq(interviewSlots.id, slotId));
    expect(slot).toMatchObject({
      status: "cancelled",
      cancelledBy: "candidate",
      cancelledByPersonId: session.personId,
      candidateAvailabilityNote: "Weekdays after 7 pm",
    });
    expect(slot?.cancelledAt).not.toBeNull();
    // ONE reading attempt (no provider here: the read lands `unreadable`,
    // the words still stand on the row and reach the company).
    expect(lanes).toEqual(["availability_note"]);

    const second = await seedOwnSlot(session.personId);
    await confirmInterviewSlot(t.db, { organizationId }, { slotId: second.slotId });
    lanes.length = 0;
    expect(
      await decideCandidateDecision(session.request(), {
        kind: "interviewCancel",
        slotId: second.slotId,
      }),
    ).toEqual({ ok: true });
    const [bare] = await t.db
      .select()
      .from(interviewSlots)
      .where(eq(interviewSlots.id, second.slotId));
    expect(bare).toMatchObject({
      status: "cancelled",
      cancelledBy: "candidate",
      candidateAvailabilityNote: null,
    });
  });

  it("refuses typed: a still-proposed slot (slot_not_confirmed), a started interview (interview_started), someone else's slot (slot_not_found), and nothing leaves cancelled (slot_cancelled)", async () => {
    const session = await signedInCandidate();
    const proposed = await seedOwnSlot(session.personId);
    expect(
      await decideCandidateDecision(session.request(), {
        kind: "interviewCancel",
        slotId: proposed.slotId,
      }),
    ).toEqual({ refused: "slot_not_confirmed" });

    const neighbour = await seedPerson("Colleague");
    const theirs = await seedOwnSlot(neighbour.id);
    await confirmInterviewSlot(t.db, { organizationId }, { slotId: theirs.slotId });
    expect(
      await decideCandidateDecision(session.request(), {
        kind: "interviewCancel",
        slotId: theirs.slotId,
      }),
    ).toEqual({ refused: "slot_not_found" });

    const started = await seedOwnSlot(session.personId);
    await confirmInterviewSlot(t.db, { organizationId }, { slotId: started.slotId });
    await t.db
      .update(interviewSlots)
      .set({ startsAt: new Date(Date.now() - 60 * 60 * 1000) })
      .where(eq(interviewSlots.id, started.slotId));
    expect(
      await decideCandidateDecision(session.request(), {
        kind: "interviewCancel",
        slotId: started.slotId,
      }),
    ).toEqual({ refused: "interview_started" });

    const own = await seedOwnSlot(session.personId);
    await confirmInterviewSlot(t.db, { organizationId }, { slotId: own.slotId });
    expect(
      await decideCandidateDecision(session.request(), {
        kind: "interviewCancel",
        slotId: own.slotId,
      }),
    ).toEqual({ ok: true });
    expect(
      await decideCandidateDecision(session.request(), {
        kind: "interviewCancel",
        slotId: own.slotId,
      }),
    ).toEqual({ refused: "slot_cancelled" });
  });
});

describe("session-scoped decision read mappers", () => {
  it("resolve the SESSION person server-side: the queue, the top, and the decided records all scope to the signed-in candidate", async () => {
    const session = await signedInCandidate();
    const { candidacyId } = await seedOwnSlot(session.personId);
    const conversation = await seedOwnConversation(session.personId);
    // A neighbour's material must not leak in.
    const neighbour = await seedPerson("Colleague");
    await seedOwnSlot(neighbour.id);
    await seedOwnConversation(neighbour.id);

    const page = await listOwnDecisionsPage(session.request());
    expect(page.entries.map((entry) => ({ kind: entry.kind, ref: entry.ref }))).toEqual([
      { kind: "slot", ref: candidacyId },
    ]);

    const top = await listOwnDecisionsTop(session.request());
    expect(top.slot.totalCount).toBe(1);
    expect(Object.keys(top)).not.toContain("meet");

    // A verb on the chat's job lands in the decided records; the queue is untouched.
    await recordInterest(
      t.db,
      { organizationId },
      {
        actorToken: session.subjectToken,
        direction: "person_to_job",
        kind: "interested",
        personToken: session.subjectToken,
        jobId: conversation.jobId,
      },
    );
    const records = await listOwnDecidedRecordsPage(session.request());
    expect(records.entries.map((entry) => entry.recordType)).toEqual(
      // The submitted application (the candidacy) is a decided record too.
      expect.arrayContaining(["apply", "interest"]),
    );
    expect((await listOwnDecisionsPage(session.request())).entries).toHaveLength(1);
  });

  it("propagate the /signin redirect for the unauthenticated", async () => {
    await expect(
      listOwnDecisionsPage(new Request("http://localhost/decisions")),
    ).rejects.toMatchObject({ status: 302 });
    await expect(
      decideCandidateDecision(new Request("http://localhost/decisions"), {
        kind: "slot",
        slotId: randomUUID(),
        response: "accepted",
      }),
    ).rejects.toMatchObject({ status: 302 });
  });
});

/** Run one loader call under the i18next middleware (the router does this in prod). */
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
  const isWrapped =
    typeof result === "object" &&
    result !== null &&
    "type" in result &&
    (result as { type: unknown }).type === "DataWithResponseInit";
  if (isWrapped) {
    return (result as unknown as { data: Unwrapped<T> }).data;
  }
  return result as Unwrapped<T>;
}

describe("candidate decision details with _panel=1", () => {
  const readDetail = async (cookie: string, kind: string, ref: string, search: string) =>
    payloadOf(
      await runWithI18n(
        new Request(`http://localhost/decisions/${kind}/${ref}${search}`, {
          headers: { cookie },
        }),
        (context) =>
          decisionDetailLoader({
            request: new Request(`http://localhost/decisions/${kind}/${ref}${search}`, {
              headers: { cookie },
            }),
            params: { kind, ref },
            context,
          } as never),
      ),
    ) as Record<string, unknown>;

  async function onboard(personId: string): Promise<void> {
    await t.db.update(persons).set({ onboardedAt: new Date() }).where(eq(persons.id, personId));
  }

  it("omits shell and metaTitle for _panel=1 and preserves the ordinary URL response (AC3)", async () => {
    const session = await signedInCandidate();
    await onboard(session.personId);
    const { candidacyId } = await seedOwnSlot(session.personId);

    const panelShape = await readDetail(session.cookie, "slot", candidacyId, "?_panel=1");
    expect(panelShape.realm).toBe("candidate");
    expect("shell" in panelShape).toBe(false);
    expect("metaTitle" in panelShape).toBe(false);
    expect((panelShape.view as { kind: string }).kind).toBe("slot");

    const pageShape = await readDetail(session.cookie, "slot", candidacyId, "");
    expect("shell" in pageShape).toBe(true);
    expect("metaTitle" in pageShape).toBe(true);
    expect((pageShape.view as { kind: string }).kind).toBe("slot");
  });

  it("renders the same folded view for resolved slots with or without _panel=1 without redirecting", async () => {
    const session = await signedInCandidate();
    await onboard(session.personId);
    const { slotId, candidacyId } = await seedOwnSlot(session.personId);
    const decided = await decideCandidateDecision(session.request(), {
      kind: "slot",
      slotId,
      response: "accepted",
    });
    expect(decided).toEqual({ ok: true });

    const pageShape = await readDetail(session.cookie, "slot", candidacyId, "");
    expect((pageShape.view as { kind: string }).kind).toBe("fold");
    const panelShape = await readDetail(session.cookie, "slot", candidacyId, "?_panel=1");
    expect(panelShape.realm).toBe("candidate");
    expect((panelShape.view as { kind: string }).kind).toBe("fold");
    expect((panelShape.view as { fold: { state: { family: string } } }).fold.state.family).toBe(
      "candidacy",
    );
  });

  it("returns 404 for the retired meeting decision even for an owned chat with or without an answer", async () => {
    const session = await signedInCandidate();
    await onboard(session.personId);
    const untouched = await seedOwnConversation(session.personId);
    const answered = await seedOwnConversation(session.personId);
    await recordInterest(
      t.db,
      { organizationId },
      {
        actorToken: session.subjectToken,
        direction: "person_to_job",
        kind: "interested",
        personToken: session.subjectToken,
        jobId: answered.jobId,
      },
    );
    for (const threadId of [untouched.threadId, answered.threadId]) {
      const panelShape = await readDetail(session.cookie, "meet", threadId, "?_panel=1");
      expect(panelShape.view, threadId).toBeNull();
    }
  });

  it("returns 404 for an unknown panel ref or kind without redirecting or revealing existence", async () => {
    const session = await signedInCandidate();
    await onboard(session.personId);
    const gone = await readDetail(session.cookie, "slot", randomUUID(), "?_panel=1");
    expect(gone.view).toBeNull();
    // Employer-registry words do not resolve on the candidate arm.
    const wrongRealm = await readDetail(session.cookie, "advance", randomUUID(), "?_panel=1");
    expect(wrongRealm.view).toBeNull();
  });

  it("leaves impressions and disclosure_events counts unchanged after repeated panel prefetches (AC7)", async () => {
    const session = await signedInCandidate();
    await onboard(session.personId);
    const { candidacyId } = await seedOwnSlot(session.personId);
    const other = await seedOwnSlot(session.personId);
    const counts = async () => ({
      impressions: (await t.db.select().from(impressions)).length,
      disclosures: (await t.db.select().from(disclosureEvents)).length,
    });
    const before = await counts();
    // The walk's reads: the open target, its neighbor prefetch, a re-visit,
    // and a vanished ref — none of them may add an exposure row.
    for (const [kind, ref] of [
      ["slot", other.candidacyId],
      ["slot", candidacyId],
      ["slot", other.candidacyId],
      ["slot", candidacyId],
      ["slot", randomUUID()],
    ] as const) {
      await readDetail(session.cookie, kind, ref, "?_panel=1");
    }
    expect(await counts()).toEqual(before);
  });
});

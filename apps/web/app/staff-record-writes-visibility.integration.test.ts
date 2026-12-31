import {
  answerAgreement,
  candidacies,
  getDb,
  interviewSlots,
  jobEvaluationForms,
  persons,
  proposeConversationInterviewSlot,
  recordAgreement,
} from "@matchwire/db";
import { first, futureSlotStart } from "@matchwire/db/testing";
import { eq } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { action as decisionsAction } from "./routes/decisions";
import { action as threadAction } from "./routes/message-thread";
import {
  absentRefs,
  answerOf,
  callEntrance,
  closeWorld,
  openWorld,
  type Refs,
  seedJobInSelection,
  tableDigests,
  withoutRefs,
  world,
} from "./testing/confidential-job-web-world";

/**
 * Staff-side confidentiality over the web's writes (ADR-0149), on a real
 * database (ADR-0056): the two claims the walk of the classified entrances
 * (`staff-web-entrance-walk.integration.test.ts`) does not take, because
 * neither is one row's request sent as each kind of caller — what a form's
 * shape tells a caller who cannot see the job, and the interview on a seat
 * that names no job.
 */

beforeAll(openWorld);
afterAll(closeWorld);

/** Post one decision to the decisions face as `cookie`; the answer with the request's references masked. */
async function decide(cookie: string, refs: Refs, fields: Record<string, string>) {
  const result = await callEntrance(decisionsAction, {
    cookie,
    url: "/org/decisions",
    params: {},
    form: { _action: "decide", ...fields },
  });
  return withoutRefs(await answerOf(result), Object.values(refs));
}

/** Post to the pair's chat as `cookie`. */
const chat = (cookie: string, page: Refs, form: Record<string, string>) =>
  callEntrance(threadAction, {
    cookie,
    url: `/messages/${page.threadId}`,
    params: { threadId: page.threadId },
    form,
  });

describe("staff writes referencing assignee-only jobs (ADR-0149)", () => {
  it("treats inaccessible screening decisions as missing even with malformed answers", async () => {
    const { assignee, colleague, admin, organizationId, t } = world;
    const hidden = await seedJobInSelection({
      ownerPersonId: assignee.personId,
      assigneeOnly: true,
    });
    await t.db.insert(jobEvaluationForms).values({
      jobId: hidden.jobId,
      organizationId,
      aspects: {
        doc: [
          {
            type: "choice",
            label: "Screening impression",
            required: true,
            options: ["Want to meet", "Decline"],
          },
        ],
        interview: [],
      },
    });
    const fields = (refs: Refs) => ({
      kind: "advance",
      candidacyId: refs.candidacyId,
      to: "screening_passed",
      docStage: "1",
      // Longer than any option the form could define.
      "aspect:0": "€".repeat(200),
    });
    const absent = absentRefs(hidden);
    const before = await tableDigests();
    for (const caller of [colleague, admin]) {
      const named = await decide(caller.cookie, hidden, fields(hidden));
      expect(named).toEqual(await decide(caller.cookie, absent, fields(absent)));
      expect(named.status).toBe(400);
    }
    expect(await tableDigests()).toEqual(before);
    // The assignee's form is defined, so the same post is the form's refusal.
    const seen = await decide(assignee.cookie, hidden, fields(hidden));
    const unheld = await decide(assignee.cookie, absent, fields(absent));
    expect(seen.status).toBe(400);
    expect(seen.body).not.toBe(unheld.body);
  });

  it("still confirms and cancels interview times through a job-independent agreement conversation", async () => {
    const { assignee, colleague, organizationId, t } = world;
    const context = { organizationId };
    const pair = await seedJobInSelection({
      ownerPersonId: assignee.personId,
      assigneeOnly: false,
    });
    const candidate = first(await t.db.select().from(persons).where(eq(persons.id, pair.personId)));
    const { agreementId } = await recordAgreement(getDb(), context, {
      actorPersonId: assignee.personId,
      threadId: pair.threadId,
    });
    await answerAgreement(getDb(), {
      personToken: candidate.subjectToken,
      agreementId,
      answer: "proceed",
    });
    const slot = await proposeConversationInterviewSlot(getDb(), context, {
      topic: { kind: "agreement", agreementId },
      personId: pair.personId,
      startsAt: futureSlotStart(9),
    });
    const seat = first(
      await t.db
        .select()
        .from(candidacies)
        .where(eq(candidacies.id, slot.candidacyId ?? "")),
    );
    expect(seat.id).not.toBe(pair.candidacyId);

    // The chat's job is one everyone sees, so the seat is everyone's: a
    // member with no assignment is answered as the assignee is.
    expect(
      await chat(colleague.cookie, pair, { _action: "confirm-slot", slotId: slot.id }),
    ).toEqual({ ok: true, intent: "confirm-slot" });
    expect(await chat(assignee.cookie, pair, { _action: "cancel-slot", slotId: slot.id })).toEqual({
      ok: true,
      intent: "cancel-slot",
      interview: true,
    });
    expect(
      first(await t.db.select().from(interviewSlots).where(eq(interviewSlots.id, slot.id))).status,
    ).toBe("cancelled");
  });
});

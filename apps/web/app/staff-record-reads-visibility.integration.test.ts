import {
  answerAgreement,
  findOpenThreadForPair,
  getDb,
  openThread,
  postMessage,
  proposeConversationInterviewSlot,
  recordAgreement,
  registerMatchDeclineCore,
  requestEvaluation,
  saveJobPeople,
  setJobAssigneeOnly,
  threadParticipants,
  threads,
  withTransaction,
} from "@matchwire/db";
import {
  first,
  futureSlotStart,
  reachMutualForTest,
  surfaceForTest,
  type TestDb,
} from "@matchwire/db/testing";
import { OPEN_THREAD_INPUT_VERSION, POST_MESSAGE_INPUT_VERSION } from "@matchwire/schema";
import { eq } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { loader as candidatePageLoader } from "./routes/candidate-detail";
import { loader as calendarFileLoader } from "./routes/interview-slot-ics";
import { loader as jobsLoader } from "./routes/jobs";
import { loader as conversationPageLoader } from "./routes/message-thread";
import { loader as staffHomeLoader } from "./routes/org-home";
import { loader as reportLoader } from "./routes/report";
import {
  answerOf,
  callEntrance,
  closeWorld,
  confirmSlotForTest,
  finishFirstRun,
  openWorld,
  type Staff,
  seedJob,
  seedPerson,
  world,
} from "./testing/confidential-job-web-world";

/**
 * Staff-side confidentiality over the web's reads (ADR-0149), on a real
 * database (ADR-0056). What a page a staff member can open answers is the
 * sweep's (`staff-web-page-sweep.integration.test.ts`), and that a reference
 * hanging off an `assignee_only` job reads as a reference nothing holds is
 * the walk's (`staff-web-entrance-walk.integration.test.ts`). What stays
 * here is what neither shape carries: a seat that names no job, a line a
 * page derives from the records its reader may be shown, what a page
 * tells each caller of an open evaluation request, and what the pages say
 * of a job a chat was on once that chat has turned to another job.
 */

let t: TestDb;
let organizationId: string;
let assignee: Staff;
let colleague: Staff;
let admin: Staff;

beforeAll(async () => {
  await openWorld();
  ({ t, organizationId, assignee, colleague, admin } = world);
});
afterAll(closeWorld);

const calendarFile = async (staff: Staff, slotId: string) =>
  answerOf(
    await callEntrance(calendarFileLoader, {
      cookie: staff.cookie,
      url: `/interview-slots/${slotId}/calendar.ics`,
      params: { slotId },
    }),
  );

describe("staff reads linked to assignee-only jobs (ADR-0149)", () => {
  it("still returns a calendar file to unassigned staff for an agreement without a job", async () => {
    const context = { organizationId };
    const { jobId } = await seedJob(assignee.personId);
    const candidate = await seedPerson("Goro Candidate");
    const threadId = first(
      await t.db
        .insert(threads)
        .values({ organizationId, subjectKind: "job", subjectRef: jobId })
        .returning(),
    ).id;
    await t.db.insert(threadParticipants).values([
      { organizationId, threadId, personId: candidate.id, role: "candidate" },
      { organizationId, threadId, personId: assignee.personId, role: "employer" },
    ]);
    const { agreementId } = await recordAgreement(getDb(), context, {
      actorPersonId: assignee.personId,
      threadId,
    });
    await answerAgreement(getDb(), {
      personToken: candidate.subjectToken,
      agreementId,
      answer: "proceed",
    });
    const slot = await proposeConversationInterviewSlot(getDb(), context, {
      topic: { kind: "agreement", agreementId },
      personId: candidate.id,
      startsAt: futureSlotStart(9),
    });
    await confirmSlotForTest(slot.id);
    // The chat's job is one everyone sees, so the seat is everyone's.
    for (const staff of [colleague, assignee]) {
      const file = await calendarFile(staff, slot.id);
      expect(file.status).toBe(200);
      expect(file.body).toContain(`/messages/${threadId}`);
    }
  });

  it("includes the conversation link in the calendar file for readers, omits it for seat-only assignees and hides the slot from everyone else", async () => {
    const context = { organizationId };
    const { jobId } = await seedJob(assignee.personId);
    // The colleague interviews for the job, and records the terms as its staff.
    await saveJobPeople(getDb(), context, {
      jobId,
      actorPersonId: null,
      people: { owners: [assignee.personId], interviewers: [colleague.personId] },
    });
    const candidate = await seedPerson("Shichiro Candidate");
    const threadId = (
      await openThread(t.db, {
        schemaVersion: OPEN_THREAD_INPUT_VERSION,
        organizationId,
        subject: { kind: "job", ref: jobId },
        participants: [
          { personId: candidate.id, role: "candidate" },
          { personId: assignee.personId, role: "employer" },
        ],
      })
    ).id;
    const { agreementId } = await recordAgreement(getDb(), context, {
      actorPersonId: colleague.personId,
      threadId,
    });
    await answerAgreement(getDb(), {
      personToken: candidate.subjectToken,
      agreementId,
      answer: "proceed",
    });
    const slot = await proposeConversationInterviewSlot(getDb(), context, {
      topic: { kind: "agreement", agreementId },
      personId: candidate.id,
      startsAt: futureSlotStart(11),
    });
    await confirmSlotForTest(slot.id);
    // The colleague leaves the job's people, and the job is kept to its assignee.
    await saveJobPeople(getDb(), context, {
      jobId,
      actorPersonId: null,
      people: { owners: [assignee.personId], interviewers: [] },
    });
    await setJobAssigneeOnly(getDb(), context, {
      jobId,
      actorPersonId: assignee.personId,
      assigneeOnly: true,
    });

    const read = await calendarFile(assignee, slot.id);
    expect(read.status).toBe(200);
    expect(read.body).toContain(`/messages/${threadId}`);
    // On the seat's staff as the terms' recorder, and no longer a reader of the chat.
    const attending = await calendarFile(colleague, slot.id);
    expect(attending.status).toBe(200);
    expect(attending.body).toContain("BEGIN:VEVENT");
    expect(attending.body).not.toContain(threadId);
    expect(attending.body).not.toContain("/messages/");
    expect(attending.body).not.toContain("URL:");
    // Neither: the answer a slot nothing holds gets.
    expect(await calendarFile(admin, slot.id)).toEqual(
      await calendarFile(admin, "00000000-0000-4000-8000-00000000dead"),
    );
    expect((await calendarFile(admin, slot.id)).status).toBe(404);
  });

  it("shows an agreement from another restricted conversation with the same person only to assigned staff", async () => {
    const context = { organizationId };
    const open = await seedJob(assignee.personId);
    const hidden = await seedJob(assignee.personId);
    await setJobAssigneeOnly(getDb(), context, {
      jobId: hidden.jobId,
      actorPersonId: assignee.personId,
      assigneeOnly: true,
    });
    const candidate = await seedPerson("Juro Candidate");
    const chatOn = async (jobId: string) =>
      (
        await openThread(t.db, {
          schemaVersion: OPEN_THREAD_INPUT_VERSION,
          organizationId,
          subject: { kind: "job", ref: jobId },
          participants: [
            { personId: candidate.id, role: "candidate" },
            { personId: assignee.personId, role: "employer" },
          ],
        })
      ).id;
    // The chat everyone reads ends; the pair's next chat is about the hidden job.
    const read = await chatOn(open.jobId);
    await t.db.update(threads).set({ closedAt: new Date() }).where(eq(threads.id, read));
    const other = await chatOn(hidden.jobId);
    const { agreementId } = await recordAgreement(getDb(), context, {
      actorPersonId: assignee.personId,
      threadId: other,
    });
    await answerAgreement(getDb(), {
      personToken: candidate.subjectToken,
      agreementId,
      answer: "proceed",
    });

    const page = async (staff: Staff) => {
      const answer = await answerOf(
        await callEntrance(conversationPageLoader, {
          cookie: staff.cookie,
          url: `/messages/${read}`,
          params: { threadId: read },
        }),
      );
      expect(answer.status).toBe(200);
      const { detail } = JSON.parse(answer.body) as {
        detail: { agreement: { id: string; answer: string; threadId: string | null } | null };
      };
      return { agreement: detail.agreement, body: answer.body };
    };
    expect((await page(assignee)).agreement).toMatchObject({
      id: agreementId,
      answer: "proceed",
      threadId: other,
    });
    for (const staff of [colleague, admin]) {
      const answer = await page(staff);
      expect(answer.agreement).toBeNull();
      expect(answer.body).not.toContain(agreementId);
      expect(answer.body).not.toContain(other);
    }
  });

  it("ignores organization-wide declines on hidden jobs without hiding the decline notice from another job", async () => {
    const context = { organizationId };
    const viewed = await seedJob(assignee.personId);
    const elsewhere = await seedJob(assignee.personId);
    const hidden = await seedJob(assignee.personId);
    await setJobAssigneeOnly(getDb(), context, {
      jobId: hidden.jobId,
      actorPersonId: assignee.personId,
      assigneeOnly: true,
    });
    const candidate = await seedPerson("Rokuro Candidate");
    const passOver = (jobId: string, kind: "requirements_unmet" | "company_unfit") =>
      withTransaction(t.db, (tx) =>
        registerMatchDeclineCore(tx, context, {
          personId: candidate.id,
          seat: { kind: "job", jobId },
          kind,
          ...(kind === "company_unfit" && { note: "Decision note" }),
          decidedBy: assignee.personId,
        }),
      );
    // A pass answers a card the job drew.
    for (const { jobId } of [elsewhere, hidden]) {
      await surfaceForTest(t.db, { organizationId, personId: candidate.id, jobId });
    }
    const onElsewhere = await passOver(elsewhere.jobId, "requirements_unmet");
    const onHidden = await passOver(hidden.jobId, "company_unfit");
    const page = async (staff: Staff) => {
      const answer = await answerOf(
        await callEntrance(candidatePageLoader, {
          cookie: staff.cookie,
          url: `/candidates/${candidate.id}?job=${viewed.jobId}`,
          params: { personId: candidate.id },
        }),
      );
      const { view } = JSON.parse(answer.body) as {
        view: {
          declines: { id: string }[];
          job: { declinedElsewhere?: { otherJobTitle: string } };
        };
      };
      return {
        declines: view.declines.map(({ id }) => id).sort(),
        elsewhere: view.job.declinedElsewhere,
      };
    };

    expect(await page(colleague)).toEqual({
      declines: [onElsewhere.id],
      elsewhere: { otherJobTitle: elsewhere.title },
    });
    // Whoever sees the job reads the organization-wide pass, and it owns the story.
    expect(await page(assignee)).toEqual({
      declines: [onElsewhere.id, onHidden.id].sort(),
      elsewhere: undefined,
    });
  });
  it("shows pending evaluations for restricted jobs only to assignees and administrators on candidate pages", async () => {
    const context = { organizationId };
    const hidden = await seedJob(assignee.personId);
    const onHidden = await seedPerson("Shichiro Candidate");
    await setJobAssigneeOnly(getDb(), context, {
      jobId: hidden.jobId,
      actorPersonId: assignee.personId,
      assigneeOnly: true,
    });
    const ask = async (jobId: string, evaluator: Staff, personIds: string[]) =>
      (
        await requestEvaluation(
          getDb(),
          context,
          { personId: assignee.personId },
          {
            jobId,
            requesterPersonId: assignee.personId,
            evaluatorPersonId: evaluator.personId,
            personIds,
          },
        )
      ).request.id;
    // The hidden job drew the person, and so did a job everyone sees: every
    // staff member may open the person's page.
    const seenByAll = await seedJob(assignee.personId);
    for (const { jobId } of [hidden, seenByAll]) {
      await surfaceForTest(t.db, { organizationId, personId: onHidden.id, jobId });
    }
    const confined = await ask(hidden.jobId, assignee, [onHidden.id]);

    const read = async (entrance: unknown, staff: Staff, url: string, params: object) => {
      const answer = await answerOf(
        await callEntrance(entrance, {
          cookie: staff.cookie,
          url,
          params: params as Record<string, string>,
        }),
      );
      expect(answer.status).toBe(200);
      return answer.body;
    };
    /** The request the person's page tells `staff` of. */
    const told = async (staff: Staff) => {
      const body = await read(candidatePageLoader, staff, `/candidates/${onHidden.id}`, {
        personId: onHidden.id,
      });
      const { view } = JSON.parse(body) as {
        view: { openRequest: { requestId: string } | null };
      };
      return { request: view.openRequest?.requestId ?? null, body };
    };

    // Whoever is no assignee reads the hidden job's request as none.
    const member = await told(colleague);
    expect(member.request).toBeNull();
    expect(member.body).not.toContain(confined);

    expect((await told(assignee)).request).toBe(confined);
    // An admin is told of the request and of nothing else of the job:
    // neither its reference nor its title is in the answer.
    const administrator = await told(admin);
    expect(administrator.request).toBe(confined);
    expect(administrator.body).not.toContain(hidden.jobId);
    expect(administrator.body).not.toContain(hidden.title);
  });
  it("keeps the original job's list, home and recruiting report results unchanged when a conversation switches jobs", async () => {
    const context = { organizationId };
    // The home answers in full only once the first-run steps are behind its reader.
    await finishFirstRun();
    const earlier = await seedJob(assignee.personId);
    const later = await seedJob(assignee.personId);
    const mover = await seedPerson("Hachiro Candidate");
    const stayer = await seedPerson("Kuro Candidate");
    // The pair forms as the job's own staff member, so the chat opens — and later turns — as it does in the product.
    const mutual = (personId: string, jobId: string) =>
      reachMutualForTest(t.db, { personId, jobId, employerToken: assignee.token });
    await mutual(stayer.id, earlier.jobId);
    await mutual(mover.id, earlier.jobId);
    const chatOf = async (personId: string) => {
      const chat = await findOpenThreadForPair(t.db, { organizationId, personId });
      if (chat === undefined) throw new Error("the pair has no open chat");
      return chat.id;
    };
    const says = (threadId: string, personId: string, seat: "candidate" | "employer") =>
      postMessage(
        t.db,
        {
          schemaVersion: POST_MESSAGE_INPUT_VERSION,
          threadId,
          senderPersonId: personId,
          body: "Best regards!",
        },
        seat,
      );
    const moverChat = await chatOf(mover.id);
    await says(await chatOf(stayer.id), stayer.id, "candidate");
    await says(moverChat, mover.id, "candidate");
    // The company answers before the chat turns.
    await says(moverChat, assignee.personId, "employer");
    await setJobAssigneeOnly(getDb(), context, {
      jobId: later.jobId,
      actorPersonId: assignee.personId,
      assigneeOnly: true,
    });

    const read = async (entrance: unknown, staff: Staff, url: string) => {
      const answer = await answerOf(
        await callEntrance(entrance, { cookie: staff.cookie, url, params: {} }),
      );
      expect(answer.status).toBe(200);
      // `generatedAt` is the read's own clock, never a fact of the job.
      return JSON.parse(answer.body, (key, value) =>
        key === "generatedAt" ? undefined : value,
      ) as unknown;
    };
    /** Every row of an answer that is about the job. */
    const rowsOf = (answer: unknown, jobId: string): unknown[] => {
      if (Array.isArray(answer)) return answer.flatMap((item) => rowsOf(item, jobId));
      if (typeof answer !== "object" || answer === null) return [];
      if ((answer as { jobId?: unknown }).jobId === jobId) return [answer];
      return Object.values(answer).flatMap((value) => rowsOf(value, jobId));
    };
    /** What the three pages say of a job to one staff member. */
    const said = async (staff: Staff, jobId: string) => {
      const ledger = rowsOf(await read(jobsLoader, staff, "/jobs"), jobId);
      const home = rowsOf(await read(staffHomeLoader, staff, "/org"), jobId);
      const report = await read(reportLoader, staff, `/report?job=${jobId}`);
      return { ledger, home, report };
    };

    const readers = [colleague, admin, assignee];
    const before = await Promise.all(readers.map((staff) => said(staff, earlier.jobId)));
    for (const answer of before) {
      // Each page does carry the job, so an equal answer below is not an empty one.
      expect(answer.ledger).toHaveLength(1);
      expect(answer.home.length).toBeGreaterThan(0);
    }

    // The chat turns to the other job.
    await mutual(mover.id, later.jobId);
    expect(await chatOf(mover.id)).toBe(moverChat);
    const turned = await Promise.all(readers.map((staff) => said(staff, earlier.jobId)));
    expect(turned).toEqual(before);
    const laterTurned = await said(assignee, later.jobId);

    // The exchange goes on under the new topic.
    await says(moverChat, mover.id, "candidate");
    await says(moverChat, assignee.personId, "employer");
    await says(moverChat, mover.id, "candidate");
    const after = await Promise.all(readers.map((staff) => said(staff, earlier.jobId)));
    expect(after).toEqual(before);

    // The same reads are not deaf to the exchange: the job the chat turned to moves for whoever sees it.
    const laterAfter = await said(assignee, later.jobId);
    expect(laterAfter.ledger).not.toEqual(laterTurned.ledger);
    expect(laterAfter.report).not.toEqual(laterTurned.report);
  });
});

import assert from "node:assert/strict";
import { expect, type Page } from "@playwright/test";
import { conversationDetailSchema, employerThreadDetailSchema } from "@matchwire/schema";
import { CORPUS, PLAN } from "../../backend/src/testing/quality-fixed-record.ts";
import { refusalEnvelope } from "../../backend/src/testing/quality-trace.ts";
import { PASSWORD, type Seat } from "./fixed-quality-runner.ts";

const DAY_MS = 86_400_000;
const MINUTE_MS = 60_000;
const HOUR_MS = 60 * 60 * 1000;

function object(value: unknown): Record<string, unknown> {
  assert.ok(value && typeof value === "object" && !Array.isArray(value));
  return value as Record<string, unknown>;
}
function entries(value: unknown): Record<string, unknown>[] {
  assert.ok(Array.isArray(value));
  return value.map(object);
}
async function goto(page: Page, path: string) {
  await page.goto(path);
  await expect(page.getByTestId("shell-header")).toHaveAttribute("data-hydrated", "true");
}
async function visibleMessage(page: Page, body: string) {
  const message = page
    .locator('li[data-testid^="message-"]')
    .filter({ has: page.getByText(body, { exact: true }) });
  const folds = page.locator('[data-testid^="agent-run-"]');
  for (const fold of await folds.all()) {
    const button = fold.locator('button[aria-expanded="false"]');
    if (await button.count()) await button.click();
  }
  await expect(message).toHaveCount(1);
  await expect(message).toBeVisible();
}

/** Every write goes through the real MCP boundary or a hydrated web form. */
export async function fixedJourney({ world, candidate, employer, check }: Seat) {
  const { database, job } = world;
  const candidatePersonId = world.candidate.id;
  const senderPersonId = world.employer.id;
  const call = async (
    actor: "candidate" | "employer",
    name: string,
    args: Record<string, unknown>,
  ) => {
    const response = await world.call(actor, name, args);
    assert.notEqual(response.isError, true);
    const value = object(response.structuredContent);
    assert.equal(value.error, undefined);
    return value;
  };
  const relevantRows = async () =>
    (
      await database.pool.query(
        "SELECT (SELECT count(*)::int FROM interests) AS interests, (SELECT count(*)::int FROM messages) AS messages, (SELECT count(*)::int FROM interview_slots) AS slots",
      )
    ).rows;
  const interest = {
    actorPersonId: candidatePersonId,
    jobId: job.id,
    direction: "person_to_job",
    kind: "interested",
  };
  let personToken: string;
  let threadId: string;
  let slotId: string;
  const expectedMessages: { body: string; senderPersonId: string; origin: string }[] = [];
  const candidateDetail = async () =>
    conversationDetailSchema.parse(
      (await call("candidate", "get_conversation", { personId: candidatePersonId, threadId }))
        .conversation,
    );
  const employerDetail = async () =>
    employerThreadDetailSchema.parse(
      (await call("employer", "get_employer_thread", { threadId })).thread,
    );
  async function messages() {
    const fromCandidate = (await candidateDetail()).messages;
    const fromEmployer = (await employerDetail()).messages;
    const projection = (rows: typeof fromCandidate) =>
      rows.map(({ body, senderPersonId, origin }) => ({ body, senderPersonId, origin }));
    assert.deepEqual(projection(fromCandidate), expectedMessages);
    assert.deepEqual(projection(fromEmployer), expectedMessages);
    assert.deepEqual(
      fromCandidate.map((m) => m.messageId),
      fromEmployer.map((m) => m.messageId),
    );
    const rows = (
      await database.pool.query(
        'SELECT body, sender_person_id AS "senderPersonId", origin FROM messages WHERE thread_id=$1 ORDER BY created_at,id',
        [threadId],
      )
    ).rows;
    assert.deepEqual(rows, expectedMessages);
  }
  async function signIn(page: Page, staff: boolean) {
    await page.goto(staff ? "/org/signin" : "/signin");
    await page
      .getByTestId(staff ? "org-signin-email" : "signin-email")
      .fill(`quality-${staff ? "employer" : "candidate"}@example.invalid`);
    if (staff) await page.getByTestId("org-signin-continue").click();
    await page.getByTestId(staff ? "org-signin-password" : "signin-password").fill(PASSWORD);
    await page.getByTestId(staff ? "org-signin-submit" : "signin-submit").click();
    await expect(page.getByTestId("shell-header")).toHaveAttribute("data-hydrated", "true");
  }
  await check("authorization", async () => {
    const before = await relevantRows();
    // A scope-short write is answered at the HTTP seam as the MCP step-up
    // challenge: 403, `WWW-Authenticate` naming the grant plus
    // the missing scope, and the `forbidden` / `insufficient_scope` envelope
    // as the body — never a tool result.
    const scope = await world.challenge("reader", "express_interest", interest);
    assert.equal(scope.status, 403);
    assert.match(
      scope.wwwAuthenticate ?? "",
      /^Bearer error="insufficient_scope", scope="intent:read intent:write"(, resource_metadata="[^"]+")?$/,
    );
    assert.deepEqual(object(object(scope.body).error), {
      code: "forbidden",
      reason: "insufficient_scope",
      details: { requiredScope: "intent:write" },
    });
    const subject = await world.call("candidate", "list_person_interests", {
      personId: world.outsider.id,
    });
    assert.equal(subject.isError, true);
    assert.equal(object(object(refusalEnvelope(subject)).error).reason, "persona_mismatch");
    assert.deepEqual(await relevantRows(), before);
    await signIn(candidate, false);
    await signIn(employer, true);
  });
  await check("interest", async () => {
    assert.equal((await call("candidate", "express_interest", interest)).mutual, false);
    const rows = entries(
      (await call("employer", "list_job_interests", { jobId: job.id })).interests,
    );
    assert.equal(rows.length, 1);
    const token = rows[0]?.personToken;
    assert.equal(typeof token, "string");
    personToken = token as string;
    assert.equal(personToken, world.candidate.subjectToken);
    const persisted = (
      await database.pool.query(
        "SELECT actor_token,person_token,job_id,direction,kind FROM interests",
      )
    ).rows;
    assert.deepEqual(persisted, [
      {
        actor_token: world.candidate.subjectToken,
        person_token: personToken,
        job_id: job.id,
        direction: "person_to_job",
        kind: "interested",
      },
    ]);
    await goto(employer, `/candidates/${candidatePersonId}?job=${job.id}`);
    await expect(employer.getByTestId(`room-propose-check-${job.id}`)).toBeEnabled();
    await expect(employer.getByTestId("room-propose-none")).toHaveCount(0);
  });
  await check("mutual-empty-chat", async () => {
    // The employer's move is the proposal; a job the person already chose
    // completes mutual on the spot (product canon §3 4.).
    const proposed = entries(
      (
        await call("employer", "propose_jobs", {
          actorPersonId: senderPersonId,
          personToken,
          jobIds: [job.id],
        })
      ).jobs,
    );
    assert.equal(proposed.length, 1);
    assert.equal(proposed[0]?.jobId, job.id);
    assert.equal(proposed[0]?.state, "mutual");
    const own = entries(
      (await call("candidate", "list_person_interests", { personId: candidatePersonId })).interests,
    );
    const theirs = entries(
      (await call("employer", "list_job_interests", { jobId: job.id })).interests,
    );
    assert.equal(own.length, 1);
    assert.equal(own[0]?.mutual, true);
    assert.equal(theirs.length, 1);
    assert.equal(theirs[0]?.mutual, true);
    const conversations = entries(
      (await call("candidate", "list_conversations", { personId: candidatePersonId }))
        .conversations,
    );
    assert.equal(conversations.length, 1);
    const id = conversations[0]?.threadId;
    assert.equal(typeof id, "string");
    threadId = id as string;
    const detail = await employerDetail();
    assert.equal(detail.threadId, threadId);
    assert.equal(detail.candidatePersonId, candidatePersonId);
    assert.equal(detail.employerParticipantPersonId, senderPersonId);
    assert.equal(detail.pairMutual, true);
    const participants = (
      await database.pool.query(
        "SELECT person_id, role FROM thread_participants WHERE thread_id=$1 ORDER BY role",
        [threadId],
      )
    ).rows;
    assert.deepEqual(participants, [
      { person_id: candidatePersonId, role: "candidate" },
      { person_id: senderPersonId, role: "employer" },
    ]);
    await messages();
    await goto(candidate, `/conversations/${threadId}`);
    await goto(employer, `/messages/${threadId}`);
    await expect(candidate.locator('li[data-testid^="message-"]')).toHaveCount(0);
    await expect(employer.getByTestId("thread-messages-empty")).toBeVisible();
    await expect(candidate.getByTestId("reply-body")).toBeVisible();
    await expect(employer.getByTestId("reply-body")).toBeVisible();
  });
  for (const actor of ["candidate", "employer"] as const) {
    await check(actor === "candidate" ? "candidate-ai-to-ui" : "employer-ai-to-ui", async () => {
      const body = actor === "candidate" ? CORPUS.candidateAgent : CORPUS.employerAgent;
      await call(actor, actor === "candidate" ? "reply_to_conversation" : "reply_to_candidate", {
        ...(actor === "candidate" ? { personId: candidatePersonId } : { senderPersonId }),
        threadId,
        body,
      });
      expectedMessages.push({
        body,
        senderPersonId: actor === "candidate" ? candidatePersonId : senderPersonId,
        origin: "agent",
      });
      const other = actor === "candidate" ? employer : candidate;
      await goto(
        other,
        actor === "candidate" ? `/messages/${threadId}` : `/conversations/${threadId}`,
      );
      await visibleMessage(other, body);
      await messages();
    });
  }
  for (const actor of ["candidate", "employer"] as const) {
    await check(actor === "candidate" ? "candidate-ui-to-mcp" : "employer-ui-to-mcp", async () => {
      const page = actor === "candidate" ? candidate : employer;
      await goto(
        page,
        actor === "candidate" ? `/conversations/${threadId}` : `/messages/${threadId}`,
      );
      const body = actor === "candidate" ? CORPUS.candidateHuman : CORPUS.employerHuman;
      await page.getByTestId("reply-body").fill(body);
      await page.getByTestId("reply-submit").click();
      await visibleMessage(page, body);
      expectedMessages.push({
        body,
        senderPersonId: actor === "candidate" ? candidatePersonId : senderPersonId,
        origin: "human",
      });
      await messages();
    });
  }
  await check("slot-proposed", async () => {
    const starts = new Date(Date.now() + PLAN.slot.daysAhead * DAY_MS);
    starts.setUTCMinutes(0, 0, 0);
    const slot = object(
      (
        await call("employer", "propose_conversation_interview_slot", {
          personId: candidatePersonId,
          jobId: job.id,
          startsAt: starts.toISOString(),
          endsAt: new Date(starts.getTime() + PLAN.slot.durationMinutes * MINUTE_MS).toISOString(),
        })
      ).slot,
    );
    assert.equal(typeof slot.slotId, "string");
    slotId = slot.slotId as string;
    const rows = (
      await database.pool.query(
        "SELECT s.id,s.status,c.person_id,r.job_id FROM interview_slots s JOIN candidacies c ON c.id=s.candidacy_id JOIN requisitions r ON r.id=c.requisition_id",
      )
    ).rows;
    assert.deepEqual(rows, [
      { id: slotId, status: "proposed", person_id: candidatePersonId, job_id: job.id },
    ]);
    await goto(candidate, "/decisions");
    await expect(candidate.getByTestId(`decision-slot-choose-${slotId}`)).toBeVisible();
    await goto(employer, `/messages/${threadId}`);
    await expect(employer.getByTestId(`thread-slot-status-${slotId}`)).toHaveText("Proposed");
  });
  await check("slot-accepted", async () => {
    await candidate.getByTestId(`decision-slot-choose-${slotId}`).click();
    // The database, not an MCP read: the poll spends none of the lane's budget.
    await expect
      .poll(
        async () =>
          (
            await database.pool.query(
              "SELECT candidate_response FROM interview_slots WHERE id=$1",
              [slotId],
            )
          ).rows[0]?.candidate_response,
      )
      .toBe("accepted");
    const rows = (await database.pool.query("SELECT id,candidate_response FROM interview_slots"))
      .rows;
    assert.deepEqual(rows, [{ id: slotId, candidate_response: "accepted" }]);
    await goto(employer, `/messages/${threadId}`);
    await expect(employer.getByTestId(`thread-slot-response-${slotId}`)).toHaveText(
      "Candidate: works",
    );
  });
  await check("slot-confirmed", async () => {
    const slot = object((await call("employer", "confirm_interview_slot", { slotId })).slot);
    assert.equal(slot.status, "confirmed");
    assert.equal((await employerDetail()).interviewSlots[0]?.status, "confirmed");
    assert.deepEqual(
      (await database.pool.query("SELECT id,status,candidate_response FROM interview_slots")).rows,
      [{ id: slotId, status: "confirmed", candidate_response: "accepted" }],
    );
    await goto(employer, `/messages/${threadId}`);
    await expect(employer.getByTestId(`thread-slot-status-${slotId}`)).toHaveText("Confirmed");
    await goto(candidate, `/engagements/${job.id}`);
    await expect(candidate.getByTestId("engagement-confirmed-slot")).toBeVisible();
    await visibleMessage(employer, CORPUS.candidateAgent);
    await visibleMessage(employer, CORPUS.employerAgent);
    await messages();
  });
  // The agreed terms and the seat they open (ADR-0229):
  // the company records terms independent of the posting in the chat, the
  // person proceeds, and a slot is proposed, answered and confirmed on the
  // agreement's own seat — {job_id: null, agreement_id}.
  let agreementId: string;
  let agreementSlotId: string;
  await check("agreement-recorded", async () => {
    const recorded = await call("employer", "record_agreement", {
      actorPersonId: senderPersonId,
      threadId,
    });
    assert.equal(typeof recorded.agreementId, "string");
    agreementId = recorded.agreementId as string;
    const rows = (
      await database.pool.query("SELECT id, answer, thread_id FROM agreements WHERE id=$1", [
        agreementId,
      ])
    ).rows;
    assert.deepEqual(rows, [{ id: agreementId, answer: null, thread_id: threadId }]);
    await goto(candidate, "/decisions");
    await expect(candidate.getByTestId(`decision-card-agreement-${agreementId}`)).toBeVisible();
  });
  await check("agreement-proceeded", async () => {
    const answered = await call("candidate", "answer_agreement", {
      personId: candidatePersonId,
      agreementId,
      answer: "proceed",
    });
    assert.equal(answered.answer, "proceed");
    const kinds = (
      await database.pool.query(
        "SELECT kind FROM thread_topics WHERE thread_id=$1 ORDER BY opened_at, id",
        [threadId],
      )
    ).rows.map((row: { kind: string }) => row.kind);
    assert.deepEqual(kinds, ["job", "agreement"]);
    // ONE MCP read (the lane's 40-call budget): the chat's topic is the
    // agreement; the messages are re-verified at the walk's end.
    const detail = await employerDetail();
    assert.equal(detail.topic?.kind, "agreement");
    assert.equal(detail.topic?.kind === "agreement" ? detail.topic.agreementId : null, agreementId);
    await goto(employer, `/messages/${threadId}`);
    await expect(employer.getByTestId("thread-slot-section")).toBeVisible();
    await expect(employer.getByTestId("thread-slot-propose-form")).toBeVisible();
  });
  await check("agreement-slot-proposed", async () => {
    const starts = new Date(Date.now() + (PLAN.slot.daysAhead + 1) * DAY_MS);
    starts.setUTCMinutes(0, 0, 0);
    const slot = object(
      (
        await call("employer", "propose_conversation_interview_slot", {
          personId: candidatePersonId,
          agreementId,
          startsAt: starts.toISOString(),
          endsAt: new Date(starts.getTime() + PLAN.slot.durationMinutes * MINUTE_MS).toISOString(),
        })
      ).slot,
    );
    assert.equal(typeof slot.slotId, "string");
    agreementSlotId = slot.slotId as string;
    const rows = (
      await database.pool.query(
        "SELECT s.id, s.status, c.person_id, r.job_id, r.agreement_id FROM interview_slots s JOIN candidacies c ON c.id=s.candidacy_id JOIN requisitions r ON r.id=c.requisition_id WHERE s.id=$1",
        [agreementSlotId],
      )
    ).rows;
    assert.deepEqual(rows, [
      {
        id: agreementSlotId,
        status: "proposed",
        person_id: candidatePersonId,
        job_id: null,
        agreement_id: agreementId,
      },
    ]);
    await goto(candidate, "/decisions");
    await expect(candidate.getByTestId(`decision-slot-choose-${agreementSlotId}`)).toBeVisible();
    // The home board carries the agreement seat as one in-progress item —
    // the agreed terms where the job title would stand, the chat as its
    // door (D-061) — beside the job's own row.
    await goto(candidate, "/");
    const homeItem = candidate.getByTestId(`home-engagement-${agreementId}`);
    await expect(homeItem).toBeVisible();
    await expect(homeItem.getByTestId(`home-engagement-agreed-terms-${agreementId}`)).toHaveText(
      "Agreed terms",
    );
    await expect(homeItem).toHaveAttribute("href", `/conversations/${threadId}`);
    await expect(candidate.getByTestId(`home-engagement-${job.id}`)).toBeVisible();
    await goto(employer, `/messages/${threadId}`);
    await expect(employer.getByTestId(`thread-slot-status-${agreementSlotId}`)).toHaveText(
      "Proposed",
    );
  });
  await check("agreement-slot-accepted", async () => {
    await goto(candidate, "/decisions");
    await candidate.getByTestId(`decision-slot-choose-${agreementSlotId}`).click();
    // The database, not an MCP read, so the poll spends none of the lane's budget.
    await expect
      .poll(
        async () =>
          (
            await database.pool.query(
              "SELECT candidate_response FROM interview_slots WHERE id=$1",
              [agreementSlotId],
            )
          ).rows[0]?.candidate_response,
      )
      .toBe("accepted");
    await goto(employer, `/messages/${threadId}`);
    await expect(employer.getByTestId(`thread-slot-response-${agreementSlotId}`)).toHaveText(
      "Candidate: works",
    );
  });
  await check("agreement-slot-confirmed", async () => {
    const slot = object(
      (await call("employer", "confirm_interview_slot", { slotId: agreementSlotId })).slot,
    );
    assert.equal(slot.status, "confirmed");
    const ledger = (
      await database.pool.query(
        "SELECT job_id, agreement_id FROM interview_confirmations WHERE candidacy_ref = (SELECT candidacy_id FROM interview_slots WHERE id=$1)",
        [agreementSlotId],
      )
    ).rows;
    assert.deepEqual(ledger, [{ job_id: null, agreement_id: agreementId }]);
    await goto(employer, `/messages/${threadId}`);
    await expect(employer.getByTestId(`thread-slot-status-${agreementSlotId}`)).toHaveText(
      "Confirmed",
    );
    // The candidate's calendar file says the agreed terms, with the chat as its room.
    const ics = await candidate.evaluate(async (path) => {
      const response = await fetch(path);
      return { status: response.status, text: await response.text() };
    }, `/interview-slots/${agreementSlotId}/calendar.ics`);
    assert.equal(ics.status, 200);
    const body = ics.text.replaceAll("\r\n ", "");
    assert.ok(body.includes("SUMMARY:Interview: agreed terms"));
    assert.ok(body.includes(`/conversations/${threadId}`));
    await messages();
  });
  // The interview on the agreed terms completes (the slot's window is moved
  // into the past — the clock is the only thing no verb can move) and the
  // person's continue decision opens on the seat: the agreed terms where the
  // job title would stand, the chat as the door; continue records the intent.
  await check("agreement-interview-continued", async () => {
    const past = new Date(Date.now() - 3 * HOUR_MS);
    await database.pool.query("UPDATE interview_slots SET starts_at=$2, ends_at=$3 WHERE id=$1", [
      agreementSlotId,
      past,
      new Date(past.getTime() + HOUR_MS),
    ]);
    const candidacyId = (
      await database.pool.query("SELECT candidacy_id FROM interview_slots WHERE id=$1", [
        agreementSlotId,
      ])
    ).rows[0]?.candidacy_id as string;
    await goto(candidate, "/decisions");
    const card = candidate.getByTestId(`decision-card-continue-${candidacyId}`);
    await expect(card).toBeVisible();
    await expect(card.getByTestId("decision-agreed-terms")).toHaveText("Agreed terms");
    await goto(candidate, `/decisions/continue/${candidacyId}`);
    await expect(candidate.getByTestId("continue-thread-link")).toHaveAttribute(
      "href",
      `/conversations/${threadId}`,
    );
    // The chat rings the decision on the agreed-terms topic and the home
    // card's next step says to answer it — the hand itself
    // stays in Decisions.
    await goto(candidate, `/conversations/${threadId}`);
    await expect(candidate.getByTestId("ring-continue")).toHaveAttribute(
      "href",
      `/decisions/continue/${candidacyId}`,
    );
    await goto(candidate, "/");
    await expect(candidate.getByTestId(`home-engagement-nextwhat-${agreementId}`)).toHaveText(
      "Answer whether to continue this selection process",
    );
    await goto(candidate, "/decisions");
    await card.getByTestId("decision-continue-accept").click();
    await expect
      .poll(
        async () =>
          (
            await database.pool.query("SELECT candidate_verdict FROM interview_slots WHERE id=$1", [
              agreementSlotId,
            ])
          ).rows[0]?.candidate_verdict,
      )
      .toBe("continue");
    assert.deepEqual(
      (await database.pool.query("SELECT state FROM candidacies WHERE id=$1", [candidacyId])).rows,
      [{ state: "applied" }],
    );
    // Answered: the entry left Decisions, so the ring left the chat.
    await goto(candidate, `/conversations/${threadId}`);
    await expect(candidate.getByTestId("conversation-ring")).toBeVisible();
    await expect(candidate.getByTestId("ring-continue")).toHaveCount(0);
    await messages();
  });
  // The company reads the seat's stance in the agreement chat and records
  // Advance on the completed slot there — the agreed-terms seat's stance home
  // (D-069); the state does not move.
  await check("agreement-verdict-recorded", async () => {
    await goto(employer, `/messages/${threadId}`);
    await expect(employer.getByTestId("thread-slot-stance")).toContainText("Selection started");
    await expect(employer.getByTestId("thread-pipeline-link")).toHaveCount(0);
    await employer.getByTestId(`thread-slot-verdict-passed-${agreementSlotId}`).click();
    await expect
      .poll(
        async () =>
          (
            await database.pool.query("SELECT employer_verdict FROM interview_slots WHERE id=$1", [
              agreementSlotId,
            ])
          ).rows[0]?.employer_verdict,
      )
      .toBe("passed");
    await expect(employer.getByTestId(`thread-slot-verdict-${agreementSlotId}`)).toContainText(
      "Passed (",
    );
    await expect(employer.getByTestId(`thread-slot-verdict-passed-${agreementSlotId}`)).toHaveCount(
      0,
    );
    const candidacyId = (
      await database.pool.query("SELECT candidacy_id FROM interview_slots WHERE id=$1", [
        agreementSlotId,
      ])
    ).rows[0]?.candidacy_id as string;
    assert.deepEqual(
      (await database.pool.query("SELECT state FROM candidacies WHERE id=$1", [candidacyId])).rows,
      [{ state: "applied" }],
    );
    await messages();
  });
}

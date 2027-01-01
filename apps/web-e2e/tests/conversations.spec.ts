import { randomUUID } from "node:crypto";
import { expect, test } from "@playwright/test";
import { scenePersonByEmail } from "../helpers/candidate-seed";
import { withDb } from "../helpers/db";
import { CHAT_REGION_NAME } from "../helpers/quality-ui-record";
import { personByEmail, signIn } from "../helpers/session";
import { CANDIDATE_PROFILE_VERSION, JOB_POSTING_VERSION } from "@matchwire/schema";

/**
 * Covers scout-room actor labels, factual events, folded agent runs, reply
 * revalidation, decision routing, passed-room read-only state,
 * job-detail round trips, and every supported entry link back to a room.
 */

const RESUME = JSON.stringify({
  schemaVersion: CANDIDATE_PROFILE_VERSION,
  basics: { name: "Scout Sender" },
});

async function seedPerson(name: string, email: string): Promise<string> {
  return await withDb(async (client) => {
    const result = await client.query<{ id: string }>(
      `INSERT INTO persons (name, email, resume) VALUES ($1, $2, $3) RETURNING id`,
      [name, email, RESUME],
    );
    const id = result.rows[0]?.id;
    if (id === undefined) throw new Error("person seed failed");
    return id;
  });
}

async function seedJob(
  organizationId: string,
  title: string,
  published: boolean,
  ownerPersonId?: string,
): Promise<string> {
  return await withDb(async (client) => {
    const result = await client.query<{ id: string }>(
      `INSERT INTO jobs (organization_id, title, posting, published_at)
       VALUES ($1, $2, $3, ${published ? "now()" : "NULL"}) RETURNING id`,
      [
        organizationId,
        title,
        JSON.stringify({
          schemaVersion: JOB_POSTING_VERSION,
          title,
          description: "E2E scout journey posting.",
          hiringOrganization: { name: "matchwire" },
        }),
      ],
    );
    const id = result.rows[0]?.id;
    if (id === undefined) throw new Error("job seed failed");
    if (ownerPersonId !== undefined) {
      await client.query(
        `INSERT INTO job_staff_assignments (organization_id, job_id, person_id, role)
         VALUES ($1, $2, $3, 'owner')`,
        [organizationId, id, ownerPersonId],
      );
    }
    return id;
  });
}

/** A job-subject thread (candidate + employer) with the employer's opening pitch. */
async function seedConversation(input: {
  organizationId: string;
  candidateId: string;
  employerId: string;
  jobId: string;
  pitch: string;
}): Promise<string> {
  return await withDb(async (client) => {
    const thread = await client.query<{ id: string }>(
      `INSERT INTO threads (organization_id, subject_kind, subject_ref) VALUES ($1, 'job', $2) RETURNING id`,
      [input.organizationId, input.jobId],
    );
    const threadId = thread.rows[0]?.id;
    if (threadId === undefined) throw new Error("thread seed failed");
    // The chat's first topic opens at its birth (one chat per company, jobs as topics).
    await client.query(
      `INSERT INTO thread_topics (organization_id, thread_id, kind, ref, opened_at)
       SELECT organization_id, id, 'job', subject_ref, created_at FROM threads WHERE id = $1`,
      [threadId],
    );
    await client.query(
      `INSERT INTO thread_participants (organization_id, thread_id, person_id, role)
       VALUES ($1, $2, $3, 'candidate'), ($1, $2, $4, 'employer')`,
      [input.organizationId, threadId, input.candidateId, input.employerId],
    );
    await client.query(
      `INSERT INTO messages (organization_id, thread_id, sender_person_id, body)
       VALUES ($1, $2, $3, $4)`,
      [input.organizationId, threadId, input.employerId, input.pitch],
    );
    return threadId;
  });
}

/** One message row with an explicit origin. */
async function seedMessage(input: {
  organizationId: string;
  threadId: string;
  senderPersonId: string;
  origin: "human" | "agent";
  body: string;
}): Promise<string> {
  return await withDb(async (client) => {
    const result = await client.query<{ id: string }>(
      `INSERT INTO messages (organization_id, thread_id, sender_person_id, origin, body)
       VALUES ($1, $2, $3, $4, $5) RETURNING id`,
      [input.organizationId, input.threadId, input.senderPersonId, input.origin, input.body],
    );
    const id = result.rows[0]?.id;
    if (id === undefined) throw new Error("message seed failed");
    return id;
  });
}

test("Chat folds agent messages, records replies and decisions, and links to posting history", async ({
  page,
}) => {
  test.setTimeout(240_000);
  const suffix = randomUUID().slice(0, 8);
  const candidateEmail = `scouted-${suffix}@example.com`;

  await signIn(page, candidateEmail, "Scouted Candidate");
  const candidate = await personByEmail(candidateEmail);
  const employerId = await seedPerson("Acme Recruiter", `scouter-${suffix}@example.com`);
  // Candidate replies route to the job's full-staff owners, not the
  // raw counterpart. Mirror the integration fixtures so this employer is a
  // routable owner of each thread subject.
  await withDb(async (client) => {
    await client.query(
      `INSERT INTO org_memberships (organization_id, person_id, role, onboarded_at) VALUES ($1, $2, 'member', now())`,
      [candidate.organizationId, employerId],
    );
  });
  // The candidate view identifies the counterpart by organization, never by
  // an individual employer. Resolve the organization organization for the assertion
  // instead of using the seeded person's name.
  const orgName = await withDb(async (client) => {
    const result = await client.query<{ name: string }>(
      "SELECT name FROM organizations WHERE id = $1",
      [candidate.organizationId],
    );
    const name = result.rows[0]?.name;
    if (name === undefined) throw new Error("organization organization missing");
    return name;
  });
  const jobA = await seedJob(
    candidate.organizationId,
    `Scout Journey A ${suffix}`,
    true,
    employerId,
  );
  const jobB = await seedJob(
    candidate.organizationId,
    `Scout Journey B ${suffix}`,
    true,
    employerId,
  );
  const jobC = await seedJob(
    candidate.organizationId,
    `Scout Journey C ${suffix}`,
    false,
    employerId,
  );
  const base = { organizationId: candidate.organizationId, candidateId: candidate.id, employerId };
  const threadA = await seedConversation({
    ...base,
    jobId: jobA,
    pitch: "I reviewed your background.",
  });
  const threadB = await seedConversation({
    ...base,
    jobId: jobB,
    pitch: "I have another position to share.",
  });
  const threadC = await seedConversation({
    ...base,
    jobId: jobC,
    pitch: "This job is about to close.",
  });
  // Create one consecutive agent run in thread A for folded-display coverage.
  const runHeadId = await seedMessage({
    organizationId: candidate.organizationId,
    threadId: threadA,
    senderPersonId: employerId,
    origin: "agent",
    body: "I will suggest three interview times.",
  });
  await seedMessage({
    organizationId: candidate.organizationId,
    threadId: threadA,
    senderPersonId: candidate.id,
    origin: "agent",
    body: "Tuesday at 10 am is an option.",
  });

  await page.goto(`/decisions?panel=meet:${threadA}`);
  await expect(page.getByTestId("decisions-empty")).toBeVisible();
  await expect(page.getByTestId("list-detail-panel")).toHaveCount(0);
  await expect(page.getByTestId("panel-not-found")).toHaveCount(0);
  const seat = await page.goto(`/decisions/meet/${threadA}`);
  expect(seat?.status()).toBe(404);
  await expect(page.getByTestId("decision-not-found")).toBeVisible();
  await page.goto(`/conversations/${threadA}`);

  // Room A shows actor bubbles, factual events, and folded agent messages.
  await expect(page.getByTestId("conversation-counterpart")).toHaveText(orgName);
  // The job is the chat's topic under the heading (D-057), never the heading's description.
  await expect(page.getByTestId("conversation-topic")).toHaveText(
    // copy-free: the topic includes the seeded job title.
    `Topic: Scout Journey A ${suffix}`,
  );
  await expect(page.getByTestId("conversation-earlier-topics")).toHaveCount(0);
  // Counterparty messages use an organization-safe label, never a personal name.
  const bubbles = page.getByTestId("conversation-messages").getByTestId(/^message-/);
  // copy-free: the company seeded this pitch.
  await expect(page.getByTestId("conversation-messages")).toContainText(
    "I reviewed your background.",
  );
  // copy-free: the staff pitch identifies its bubble.
  const pitchBubble = bubbles.filter({ hasText: "I reviewed your background." });
  await expect(pitchBubble).toContainText("Them");
  // Arrival is a factual system event.
  await expect(page.getByTestId("sys-arrival")).toHaveText("The chat opened");
  // Consecutive agent messages start in a closed fold.
  const agentRun = page.getByTestId(`agent-run-${runHeadId}`);
  await expect(agentRun).toBeVisible();
  const agentRunToggle = agentRun.getByRole("button");
  // copy-free: the summary includes both seeded agent messages in its count.
  await expect(agentRunToggle).toContainText("2 messages between agents");
  // copy-free: the first agent message is seeded.
  await expect(page.getByText("I will suggest three interview times.")).toBeHidden();
  await agentRunToggle.click();
  // copy-free: the first agent message is seeded.
  await expect(page.getByText("I will suggest three interview times.")).toBeVisible();

  // Blank replies return 400; successful replies preserve the fold's open state.
  await page.getByTestId("reply-body").fill("   ");
  await page.getByTestId("reply-submit").click();
  await expect(page.getByTestId("conversation-error")).toHaveText("Please enter a message.");

  await page.getByTestId("reply-body").fill("Can I work remotely?");
  await page.getByTestId("reply-submit").click();
  // copy-free: the candidate typed this question.
  await expect(page.getByTestId("conversation-messages")).toContainText("Can I work remotely?");
  // copy-free: the candidate reply identifies its bubble.
  const replyBubble = bubbles.filter({ hasText: "Can I work remotely?" });
  await expect(replyBubble).toContainText("You");
  // The quality UI lane counts a sent reply only as a list item under this region.
  await expect(
    page
      .getByRole("region", { name: CHAT_REGION_NAME, exact: true })
      .getByRole("listitem")
      // copy-free: the candidate typed this question.
      .filter({ hasText: "Can I work remotely?" }),
  ).toContainText("You");
  await expect(page.getByTestId("reply-status")).toHaveText("Your reply was sent.");
  // Keying the uncontrolled fold by the run head preserves open state after revalidation.
  // copy-free: the first agent message is seeded.
  await expect(page.getByText("I will suggest three interview times.")).toBeVisible();

  // The reply rode the existing message_received path to the employer only
  // (scoped to this test's pair — other serial suites share the e2e DB).
  const pairDeliveries = async (): Promise<Array<{ kind: string; recipient_token: string }>> =>
    await withDb(
      async (client) =>
        (
          await client.query<{ kind: string; recipient_token: string }>(
            `SELECT kind, recipient_token FROM notification_deliveries
            WHERE recipient_token IN (SELECT subject_token FROM persons WHERE id = ANY($1))`,
            [[candidate.id, employerId]],
          )
        ).rows,
    );
  const employer = await scenePersonByEmail(`scouter-${suffix}@example.com`);
  expect(await pairDeliveries()).toEqual([
    { kind: "message_received", recipient_token: employer.subjectToken },
  ]);

  // An undecided room exposes no inline decision UI and no door to a
  // decision: only the history link remains.
  await expect(page.getByTestId("decline-open")).toHaveCount(0);
  await expect(page.getByTestId("conversation-decided-note")).toHaveCount(0);
  await expect(page.getByTestId("ring-log")).toBeVisible();
  await expect(page.getByTestId("conversation-ring").getByRole("link")).toHaveCount(1);

  // The person's verbs arrive on living doors (the job page, a match card, a
  // proposal's answer); the room only reads the fold, so the walk records them
  // directly: interested on job A, a reasoned withdrawal on job B.
  const { subjectToken: candidateToken } = await scenePersonByEmail(candidateEmail);
  await withDb(async (client) => {
    await client.query(
      `INSERT INTO interests
         (organization_id, provenance, occurred_at, actor_token, direction, person_token, job_id, kind, rationale)
       VALUES ($1, 'provided', now() - interval '2 seconds', $2, 'person_to_job', $2, $3, 'interested', NULL),
              ($1, 'provided', now() - interval '1 second', $2, 'person_to_job', $2, $4, 'withdrawn', 'The timing does not work for me')`,
      [candidate.organizationId, candidateToken, jobA, jobB],
    );
  });

  // An accepted room links to its immutable decision record.
  await page.goto(`/conversations/${threadA}`);
  await expect(page.getByTestId("conversation-decided-note")).toContainText("Decided:");
  await expect(page.getByTestId("conversation-decided-log-link")).toBeVisible();
  await expect(page.getByTestId("conversation-triage-state")).toHaveText("Interested");
  await expect(page.getByTestId("ring-log")).toBeVisible();

  // Declined rooms remain readable records without a reply composer.
  await page.goto(`/conversations/${threadB}`);
  await expect(page.getByTestId("conversation-triage-state")).toHaveText(
    "Declined / not interested",
  );
  await expect(page.getByTestId("reply-body")).toHaveCount(0);
  await expect(page.getByTestId("conversation-passed-note")).toContainText(
    /You passed on .+\. This chat remains as a record\./,
  );

  // An unpublished job renders only the honest no-record message.
  await page.goto(`/conversations/${threadC}`);
  await expect(page.getByTestId("conversation-no-posting")).toHaveText(
    "There is no posting record for this chat.",
  );
  await expect(page.getByTestId("conversation-job-link")).toHaveCount(0);

  // Job-detail navigation carries thread context and returns to the same room.
  await page.goto(`/conversations/${threadA}`);
  await page.getByTestId("conversation-job-link").click();
  await expect(page).toHaveURL(new RegExp(`/search/${jobA}\\?from=thread&t=${threadA}`));
  await expect(page.getByTestId("posting-title")).toHaveText(`Scout Journey A ${suffix}`);
  await page.goBack();
  await expect(page).toHaveURL(new RegExp(`/conversations/${threadA}$`));

  // Verify the remaining entry links: decision log and engagement.

  // Decision-log links exist for both accepted and declined scout records.
  await page.goto("/decisions?tab=log");
  await expect(page.getByTestId(/^record-thread-link-/)).toHaveCount(2);
  await page
    .getByTestId(/^record-thread-link-/)
    .first()
    .click();
  await expect(page).toHaveURL(new RegExp(`/conversations/${threadB}$`));

  // Adding counterpart interest makes the fold mutual and exposes the room from
  // the active-engagement card.
  await withDb(async (client) => {
    await client.query(
      `INSERT INTO interests
         (organization_id, provenance, occurred_at, actor_token, direction, person_token, job_id, kind)
       VALUES ($1, 'provided', now(), $2, 'job_to_person', $3, $4, 'interested')`,
      [candidate.organizationId, employer.subjectToken, candidateToken, jobA],
    );
  });
  await page.goto(`/engagements/${jobA}`);
  await page.getByTestId("engagement-view-thread").click();
  await expect(page).toHaveURL(new RegExp(`/conversations/${threadA}$`));
});

test("Asking for another job updates the toast, request chip and chat history", async ({
  page,
}) => {
  const suffix = randomUUID().slice(0, 8);
  const candidateEmail = `request-${suffix}@example.com`;
  await signIn(page, candidateEmail, "Request Candidate");
  const candidate = await personByEmail(candidateEmail);
  const employerId = await seedPerson("Acme Recruiter", `request-scouter-${suffix}@example.com`);
  const jobA = await seedJob(candidate.organizationId, `Request Job A ${suffix}`, true, employerId);
  const threadId = await seedConversation({
    organizationId: candidate.organizationId,
    candidateId: candidate.id,
    employerId,
    jobId: jobA,
    pitch: "I am writing about job A.",
  });

  await page.goto(`/conversations/${threadId}`);
  await expect(page).toHaveURL(new RegExp(`/conversations/${threadId}$`));
  await expect(page.getByTestId("shell-header")).toHaveAttribute("data-hydrated", "true");
  // The card sits between the topic's essentials and the ring: a hand, no chip yet.
  await expect(page.getByTestId("conversation-other-job")).toBeVisible();
  await expect(page.getByTestId("conversation-proposal-requested")).toHaveCount(0);
  await page.getByTestId("request-proposal").click();
  // The double signal (D-065): the toast, and the card turned into the chip.
  await expect(page.getByTestId("toast")).toContainText("to propose another job.");
  await expect(page.getByTestId("conversation-proposal-requested")).toContainText(
    // copy-free: the request date follows this prefix.
    "Proposal requested ·",
  );
  await expect(page.getByTestId("request-proposal")).toHaveCount(0);
  // History keeps the request as one line; the composer is still there.
  await expect(page.getByTestId("conversation-messages")).toContainText(
    "You asked for another job. They received it.",
  );
  await expect(page.getByTestId("reply-body")).toBeVisible();
  // One row of the fact, nothing else written.
  const rows = await withDb(
    async (client) =>
      (
        await client.query<{ count: string }>(
          `SELECT count(*)::text AS count FROM proposal_requests WHERE thread_id = $1 AND person_id = $2`,
          [threadId, candidate.id],
        )
      ).rows,
  );
  expect(rows).toEqual([{ count: "1" }]);
});

test("A failed reply stays in the composer until retry sends it and clears the error", async ({
  page,
}) => {
  test.setTimeout(240_000);
  const suffix = randomUUID().slice(0, 8);
  const candidateEmail = `reply-cut-${suffix}@example.com`;
  await signIn(page, candidateEmail, "Reply Cut Candidate");
  const candidate = await personByEmail(candidateEmail);
  const employerId = await seedPerson("Acme Recruiter", `reply-cut-staff-${suffix}@example.com`);
  await withDb(async (client) => {
    await client.query(
      `INSERT INTO org_memberships (organization_id, person_id, role, onboarded_at) VALUES ($1, $2, 'member', now())`,
      [candidate.organizationId, employerId],
    );
  });
  const jobId = await seedJob(
    candidate.organizationId,
    `Reply Cut Job ${suffix}`,
    true,
    employerId,
  );
  const threadId = await seedConversation({
    organizationId: candidate.organizationId,
    candidateId: candidate.id,
    employerId,
    jobId,
    pitch: "I reviewed your background.",
  });

  await page.goto(`/conversations/${threadId}`);
  await expect(page.getByTestId("shell-header")).toHaveAttribute("data-hydrated", "true");

  // Cut the line to the room's single-fetch endpoint entirely — the POST and
  // any GET behind it: a failed send must not re-read the page (that read
  // would fail too and take the shell's boundary with it).
  let cut = true;
  await page.route("**/conversations/*.data*", async (route) => {
    if (cut) await route.abort("failed");
    else await route.continue();
  });

  // AC1: the send never reaches a verdict — the chat stays, the Banner says
  // so with the retry, the box keeps the text, no boundary, no toast.
  // copy-free: the reply is user input.
  await page.getByTestId("reply-body").fill("This is my draft reply.");
  await page.getByTestId("reply-submit").click();
  const banner = page.getByTestId("conversation-error");
  await expect(banner).toBeVisible();
  await expect(banner).toHaveAttribute("role", "alert");
  await expect(banner).toContainText("Could not send. Check your connection and try again.");
  await expect(page.getByTestId("conversation-error-retry")).toBeVisible();
  await expect(page.getByTestId("conversation-messages")).toBeVisible();
  await expect(page.getByText("Back to home")).toHaveCount(0);
  // copy-free: the reply is user input.
  await expect(page.getByTestId("reply-body")).toHaveValue("This is my draft reply.");
  await expect(page.getByTestId("toast")).toHaveCount(0);
  const sentWhileCut = await withDb(
    async (client) =>
      (
        await client.query<{ count: string }>(
          `SELECT count(*)::text AS count FROM messages WHERE thread_id = $1 AND sender_person_id = $2`,
          [threadId, candidate.id],
        )
      ).rows,
  );
  expect(sentWhileCut).toEqual([{ count: "0" }]);

  // AC2: the line comes back — the retry sends the same reply, which lands
  // as the person's own bubble, empties the box and clears the Banner.
  cut = false;
  await page.getByTestId("conversation-error-retry").click();
  // copy-free: the reply is user input.
  await expect(page.getByTestId("conversation-messages")).toContainText("This is my draft reply.");
  await expect(page.getByTestId("reply-body")).toHaveValue("");
  await expect(page.getByTestId("conversation-error")).toHaveCount(0);
  await expect(page.getByTestId("toast")).toHaveCount(0);
  const sent = await withDb(
    async (client) =>
      (
        await client.query<{ body: string }>(
          `SELECT body FROM messages WHERE thread_id = $1 AND sender_person_id = $2`,
          [threadId, candidate.id],
        )
      ).rows,
  );
  // copy-free: the reply is user input.
  expect(sent).toEqual([{ body: "This is my draft reply." }]);
});

test("Replying to a salary question clears the request from Home and Decisions", async ({
  page,
}) => {
  const suffix = randomUUID().slice(0, 8);
  const candidateEmail = `asked-fact-${suffix}@example.com`;
  await signIn(page, candidateEmail, "Asked Fact Candidate");
  const candidate = await personByEmail(candidateEmail);
  const employerId = await seedPerson("Acme Recruiter", `asked-fact-staff-${suffix}@example.com`);
  await withDb(async (client) => {
    await client.query(
      `INSERT INTO org_memberships (organization_id, person_id, role, onboarded_at) VALUES ($1, $2, 'member', now())`,
      [candidate.organizationId, employerId],
    );
  });
  const jobId = await seedJob(
    candidate.organizationId,
    `Asked Fact Job ${suffix}`,
    true,
    employerId,
  );
  const threadId = await seedConversation({
    organizationId: candidate.organizationId,
    candidateId: candidate.id,
    employerId,
    jobId,
    pitch: "Could you share your desired salary?",
  });
  // What the arrival-time run records a minute after the message lands: this
  // message asks for the desired salary, which the fresh profile leaves empty.
  const companyName = await withDb(async (client) => {
    await client.query(
      `INSERT INTO conversation_asked_facts (thread_id, person_id, message_id, section_id, recorded_at)
       SELECT $1, $2, id, 'desiredSalary', now() FROM messages WHERE thread_id = $1 ORDER BY created_at DESC, id DESC LIMIT 1`,
      [threadId, candidate.id],
    );
    const row = (
      await client.query<{ name: string }>("SELECT name FROM organizations WHERE id = $1", [
        candidate.organizationId,
      ])
    ).rows[0];
    if (row === undefined) throw new Error("organization missing");
    return row.name;
  });

  // The home: the fact section stands the card, titled with who asked what.
  await page.goto("/");
  const card = page.getByTestId("decision-card-fact-desiredSalary");
  await expect(card).toBeVisible();
  await expect(card).toContainText(
    // copy-free: the prompt includes the company name and profile section.
    `${companyName} asked about "Desired salary" in a message`,
  );
  await page.screenshot({ path: "artifacts/home-salary-question.png", fullPage: true });

  // The queue draws the same card.
  await page.goto("/decisions?tab=fact");
  await expect(page.getByTestId("decision-card-fact-desiredSalary")).toBeVisible();

  // Reply in the chat — any reply: the company's ask no longer waits on the person.
  await page.goto(`/conversations/${threadId}`);
  await expect(page.getByTestId("shell-header")).toHaveAttribute("data-hydrated", "true");
  await page.getByTestId("reply-body").fill("Thanks for reaching out. I will follow up soon.");
  await page.getByTestId("reply-submit").click();
  await expect(page.getByTestId("conversation-messages")).toContainText(
    // copy-free: the candidate typed this reply.
    "Thanks for reaching out. I will follow up soon.",
  );

  await page.goto("/");
  await expect(page.getByTestId("shell-header")).toHaveAttribute("data-hydrated", "true");
  await expect(page.getByTestId("decision-card-fact-desiredSalary")).toHaveCount(0);
  await page.goto("/decisions?tab=fact");
  await expect(page.getByTestId("shell-header")).toHaveAttribute("data-hydrated", "true");
  await expect(page.getByTestId("decision-card-fact-desiredSalary")).toHaveCount(0);
  // The record stays; only the read stopped standing it.
  const rows = await withDb(
    async (client) =>
      (
        await client.query<{ count: string }>(
          "SELECT count(*)::text AS count FROM conversation_asked_facts WHERE thread_id = $1",
          [threadId],
        )
      ).rows,
  );
  expect(rows).toEqual([{ count: "1" }]);
});

test("A candidate reads the notice before the first reply draft, agrees, and stops it again in settings", async ({
  page,
}) => {
  test.setTimeout(240_000);
  const suffix = randomUUID().slice(0, 8);
  const candidateEmail = `reply-assist-${suffix}@example.com`;
  await signIn(page, candidateEmail, "Reply Assist Candidate");
  const candidate = await personByEmail(candidateEmail);
  const employerId = await seedPerson("Acme Recruiter", `reply-assist-staff-${suffix}@example.com`);
  await withDb(async (client) => {
    await client.query(
      `INSERT INTO org_memberships (organization_id, person_id, role, onboarded_at) VALUES ($1, $2, 'member', now())`,
      [candidate.organizationId, employerId],
    );
  });
  const jobId = await seedJob(
    candidate.organizationId,
    `Reply Assist Job ${suffix}`,
    true,
    employerId,
  );
  const threadId = await seedConversation({
    organizationId: candidate.organizationId,
    candidateId: candidate.id,
    employerId,
    jobId,
    pitch: "Do you use English at work?",
  });
  /** The person's consent rows, oldest first: the notice version and whether each still stands. */
  const consents = async () =>
    await withDb(
      async (client) =>
        (
          await client.query<{ notice_version: string; standing: boolean }>(
            `SELECT notice_version, withdrawn_at IS NULL AS standing
             FROM reply_assist_consents WHERE person_id = $1 ORDER BY granted_at, id`,
            [candidate.id],
          )
        ).rows,
    );

  await page.goto(`/conversations/${threadId}`);
  await expect(page.getByTestId("shell-header")).toHaveAttribute("data-hydrated", "true");
  // Nobody consents by signing up: the box opens empty and the pill offers a draft.
  expect(await consents()).toEqual([]);
  await expect(page.getByTestId("reply-body")).toHaveValue("");
  const pill = page.getByTestId("reply-polish");
  await expect(pill).toHaveAttribute("data-mode", "draft");

  // The first press sends nothing: it opens the notice, which names what is
  // sent, the provider and the purpose, and where to stop it.
  let draftRequests = 0;
  page.on("request", (request) => {
    if (request.method() === "POST" && (request.postData() ?? "").includes("redraft")) {
      draftRequests += 1;
    }
  });
  await pill.click();
  const notice = page.getByTestId("reply-assist-consent");
  await expect(notice).toBeVisible();
  await expect(notice).toHaveAttribute("role", "dialog");
  await expect(notice).toContainText("Before matchwire prepares reply drafts");
  await expect(notice).toContainText("Anthropic, the provider of the AI model");
  await expect(notice).toContainText(
    "They are sent to draft your reply and to find the profile items the company asked you about.",
  );
  await expect(notice).toContainText(
    "You can stop this at any time under AI coordinator in Settings.",
  );
  expect(draftRequests).toBe(0);
  expect(await consents()).toEqual([]);

  // Closing it records nothing, and focus returns to the pill.
  await notice.getByTestId("dialog-close").click();
  await expect(notice).toHaveCount(0);
  await expect(pill).toBeFocused();
  expect(await consents()).toEqual([]);

  // Agreeing records the consent with the request that asks for the draft.
  await pill.click();
  await page.getByTestId("reply-assist-agree").click();
  await expect(notice).toHaveCount(0);
  await expect.poll(consents).toEqual([{ notice_version: "1", standing: true }]);
  expect(draftRequests).toBe(1);

  // The settings show it on, and the same switch stops it.
  await page.goto("/profile?settings=coordinator");
  const setting = page.getByTestId("reply-assist-setting");
  await expect(setting).toBeVisible();
  await expect(page.getByTestId("reply-assist-notice")).toContainText(
    "Anthropic, the provider of the AI model",
  );
  const toggle = page.getByTestId("reply-assist-toggle");
  await expect(toggle).toHaveAttribute("aria-checked", "true");
  await expect(page.getByTestId("reply-assist-state")).toHaveText("Prepared");
  await toggle.click();
  await expect(toggle).toHaveAttribute("aria-checked", "false");
  await expect(page.getByTestId("reply-assist-state")).toHaveText("Not prepared");
  await expect.poll(consents).toEqual([{ notice_version: "1", standing: false }]);

  // Stopped, the chat asks again before a draft, and a reply by hand still sends.
  await page.goto(`/conversations/${threadId}`);
  await expect(page.getByTestId("shell-header")).toHaveAttribute("data-hydrated", "true");
  await page.getByTestId("reply-body").fill("");
  await page.getByTestId("reply-polish").click();
  await expect(page.getByTestId("reply-assist-consent")).toBeVisible();
  await page.getByTestId("dialog-close").click();
  // copy-free: the reply is user input.
  await page.getByTestId("reply-body").fill("Yes, every day.");
  await page.getByTestId("reply-submit").click();
  // copy-free: the reply is user input.
  await expect(page.getByTestId("conversation-messages")).toContainText("Yes, every day.");
  expect(await consents()).toEqual([{ notice_version: "1", standing: false }]);
});

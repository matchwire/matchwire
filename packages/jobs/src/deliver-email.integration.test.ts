import { inspect } from "node:util";
import {
  agreements,
  staffRecordViewer,
  candidacies,
  candidateAuthUsers,
  createEmailChannel,
  deletePerson,
  enqueueEmailDeliveryForNotification,
  INTERVIEW_SLOT_ICS_FILENAME,
  emailDeliveries,
  inAppChannel,
  interviewSlots,
  jobs,
  notificationDeliveries,
  openThread,
  organizations,
  orgMemberships,
  persons,
  publishNotification,
  recordEmailSuppression,
  requisitions,
  setDisclosurePolicy,
  setNotificationPreference,
  setPersonLocale,
  setPersonTimeZone,
  staffAuthUsers,
  transitionCandidacy,
  interests,
} from "@matchwire/db";
import {
  createTestDb,
  first,
  futureSlotStart,
  icsUtcStamp,
  type TestDb,
  truncateAll,
  openCandidacyForTest,
} from "@matchwire/db/testing";
import {
  CANDIDATE_PROFILE_VERSION,
  DELIVER_EMAIL_MAX_ATTEMPTS,
  type JobContact,
  NOTIFICATION_EVENT_VERSION,
  OPEN_THREAD_INPUT_VERSION,
  type SupportedLocale,
  JOB_POSTING_VERSION,
} from "@matchwire/schema";
import { eq, sql } from "drizzle-orm";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import {
  deliverEmail,
  type SendNotificationMail,
  SMTP_TIMEOUT_DEFAULTS_MS,
  withSmtpTimeouts,
} from "./deliver-email";
import {
  candidacyStageChangedMail,
  formatInterviewStartTime,
  interviewReminderMail,
  interviewScheduleConfirmedMail,
  interviewCancelledMail,
  interviewSlotNudgeMail,
  notificationMailFor,
  staffInterviewStartMail,
  staffNotificationMailFor,
} from "./notification-mail-catalog";

/** The default nodemailer transport is exercised through this mock — every
 * other case injects the `send` seam and never reaches it. */
const transport = vi.hoisted(() => {
  const sendMail = vi.fn(async (): Promise<unknown> => ({}));
  return { sendMail, createTransport: vi.fn(() => ({ sendMail })) };
});
vi.mock("nodemailer", () => ({ createTransport: transport.createTransport }));

/**
 * A real database and fake transport seam verify the
 * email delivery worker — recipient re-resolution at send time (erased ⇒
 * fail-closed permanent skip, no throw), the recipient-locale catalog,
 * transient throw-to-retry with attempts counting, permanent fast-fail, and
 * the idempotent already-delivered no-op.
 */

const SMTP_ENV = {
  MW_SMTP_URL: "smtp://localhost:2525",
  MW_SMTP_FROM: "matchwire <noreply@example.com>",
};

const resume = { schemaVersion: CANDIDATE_PROFILE_VERSION, basics: { name: "Test Person" } };

let t: TestDb;
let organizationId: string;
/**
 * Another organization, older than the one every event here belongs to. A job queued by an
 * earlier release carries the oldest organization's id, and the message must still be right.
 */
let olderOrganizationId: string;

beforeAll(async () => {
  t = await createTestDb();
});
afterAll(async () => {
  await t.drop();
});
beforeEach(async () => {
  await truncateAll(t.db);
  await t.db.execute(sql`DELETE FROM graphile_worker._private_jobs`);
  olderOrganizationId = first(
    await t.db
      .insert(organizations)
      .values({ name: "older organization", createdAt: new Date("2020-01-01T00:00:00Z") })
      .returning(),
  ).id;
  organizationId = first(
    await t.db.insert(organizations).values({ name: "mail worker organization" }).returning(),
  ).id;
});

/** A recording fake send seam that succeeds (or throws `failure`). */
function fakeSend(failure?: Error) {
  const calls: Array<Parameters<SendNotificationMail>[0]> = [];
  const send: SendNotificationMail = async (mail) => {
    calls.push(mail);
    if (failure !== undefined) throw failure;
  };
  return { send, calls };
}

async function seedCandidate(locale: SupportedLocale = "en") {
  const email = `cand-${crypto.randomUUID()}@example.com`;
  const person = first(
    await t.db.insert(persons).values({ name: "Taro Candidate", resume, locale }).returning(),
  );
  await t.db.insert(candidateAuthUsers).values({
    name: "Taro Candidate",
    email,
    emailVerified: true,
    personId: person.id,
  });
  return { person, email };
}

async function seedStaff(locale: SupportedLocale = "ja") {
  const email = `staff-${crypto.randomUUID()}@example.com`;
  const person = first(
    await t.db.insert(persons).values({ name: "Hana Recruiter", resume, locale }).returning(),
  );
  await t.db.insert(staffAuthUsers).values({
    name: "Hana Recruiter",
    email,
    emailVerified: true,
    personId: person.id,
    organizationId,
  });
  return { person, email };
}

/** Publish one interview_completed through the email channel; return the attempt row. */
async function seedAttempt(recipientToken: string) {
  await publishNotification(
    t.db,
    {
      schemaVersion: NOTIFICATION_EVENT_VERSION,
      addressedTo: "candidate",
      kind: "interview_completed",
      organizationId: organizationId,
      recipientToken,
      subject: { kind: "candidacy", ref: crypto.randomUUID() },
      occurredAt: new Date(),
    },
    [createEmailChannel(() => t.db, SMTP_ENV)],
  );
  return first(await t.db.select().from(emailDeliveries));
}

const deps = (send: SendNotificationMail, attempt = 1) => ({
  send,
  env: SMTP_ENV,
  attempt,
  maxAttempts: DELIVER_EMAIL_MAX_ATTEMPTS,
});

async function seedDualRoleRecipient() {
  const { person, email } = await seedStaff("en");
  const candidateEmail = `cand-${crypto.randomUUID()}@example.com`;
  await t.db.insert(candidateAuthUsers).values({
    name: "Hana Recruiter",
    email: candidateEmail,
    emailVerified: true,
    personId: person.id,
  });
  return { person, email, candidateEmail };
}

describe("deliver-email worker", () => {
  it("proposal_received counts the jobs still awaiting an answer — a job that completed mutual on the spot rides mutual_interest instead", async () => {
    const { person } = await seedCandidate("en");
    const seedJob = async (title: string, owner = organizationId) =>
      first(
        await t.db
          .insert(jobs)
          .values({
            organizationId: owner,
            title,
            posting: {
              schemaVersion: JOB_POSTING_VERSION,
              title,
              description: "Proposal mail fixture.",
              hiringOrganization: { name: "matchwire" },
            },
            publishedAt: new Date(),
          })
          .returning(),
      ).id;
    const [jobA, jobB, jobC] = [await seedJob("A"), await seedJob("B"), await seedJob("C")];
    const proposedAt = new Date("2026-06-01T09:00:00Z");
    const employerToken = crypto.randomUUID();
    // The person already said interested to job A: the proposal completes
    // that pair mutual on the spot, so only B and C await an answer.
    await t.db.insert(interests).values([
      {
        organizationId,
        provenance: "provided",
        occurredAt: new Date("2026-05-31T09:00:00Z"),
        actorToken: person.subjectToken,
        direction: "person_to_job",
        personToken: person.subjectToken,
        jobId: jobA,
        kind: "interested",
      },
      ...[jobA, jobB, jobC].map((jobId) => ({
        organizationId,
        provenance: "provided" as const,
        occurredAt: proposedAt,
        actorToken: employerToken,
        direction: "job_to_person" as const,
        personToken: person.subjectToken,
        jobId,
        kind: "offered",
      })),
      // Another organization's proposal of the same instant: a job here, terms below.
      {
        organizationId: olderOrganizationId,
        provenance: "provided",
        occurredAt: proposedAt,
        actorToken: crypto.randomUUID(),
        direction: "job_to_person",
        personToken: person.subjectToken,
        jobId: await seedJob("D", olderOrganizationId),
        kind: "offered",
      },
    ]);
    const { person: recorder } = await seedStaff();
    await t.db.insert(agreements).values({
      organizationId: olderOrganizationId,
      personId: person.id,
      threadId: null,
      origin: "proposal",
      recordedByPersonId: recorder.id,
      recordedAt: proposedAt,
    });
    await publishNotification(
      t.db,
      {
        schemaVersion: NOTIFICATION_EVENT_VERSION,
        addressedTo: "candidate",
        kind: "proposal_received",
        organizationId,
        recipientToken: person.subjectToken,
        subject: {
          kind: "organization",
          ref: organizationId,
          seat: { kind: "job", ref: crypto.randomUUID() },
        },
        occurredAt: proposedAt,
        dedupeKey: `proposal:${organizationId}:${person.subjectToken}:${crypto.randomUUID()}`,
      },
      [createEmailChannel(() => t.db, SMTP_ENV)],
    );
    const attempt = first(await t.db.select().from(emailDeliveries));
    const { send, calls } = fakeSend();
    await deliverEmail(
      t.db,
      { organizationId: olderOrganizationId, emailDeliveryId: attempt.id },
      deps(send),
    );
    expect(calls).toHaveLength(1);
    expect(calls[0]?.text).toContain("A company sent you 2 proposals");
  });

  it("proposal_received counts the terms row too — terms alone is one proposal, two waiting jobs beside the terms are three", async () => {
    const { person } = await seedCandidate("en");
    const recorder = first(
      await t.db.insert(persons).values({ name: "Hana Recruiter", resume }).returning(),
    );
    const proposedAt = new Date("2026-06-01T09:00:00Z");
    const termsRow = first(
      await t.db
        .insert(agreements)
        .values({
          organizationId,
          personId: person.id,
          threadId: null,
          origin: "proposal",
          recordedByPersonId: recorder.id,
          recordedAt: proposedAt,
        })
        .returning(),
    );
    const publish = (dedupe: string, occurredAt: Date) =>
      publishNotification(
        t.db,
        {
          schemaVersion: NOTIFICATION_EVENT_VERSION,
          addressedTo: "candidate",
          kind: "proposal_received",
          organizationId,
          recipientToken: person.subjectToken,
          subject: {
            kind: "organization",
            ref: organizationId,
            seat: { kind: "job", ref: crypto.randomUUID() },
          },
          occurredAt,
          dedupeKey: `proposal:${organizationId}:${person.subjectToken}:${dedupe}`,
        },
        [createEmailChannel(() => t.db, SMTP_ENV)],
      );
    await publish(termsRow.id, proposedAt);
    const [termsAttempt] = await t.db.select().from(emailDeliveries);
    const { send, calls } = fakeSend();
    await deliverEmail(
      t.db,
      { organizationId: olderOrganizationId, emailDeliveryId: termsAttempt?.id as string },
      deps(send),
    );
    expect(calls).toHaveLength(1);
    expect(calls[0]?.text).toContain("A company sent you a proposal");
    expect(calls[0]?.text).toContain("terms independent of any job posting");

    // Two jobs proposed later beside the standing terms: that delivery counts three.
    const laterAt = new Date("2026-06-02T09:00:00Z");
    const seedJob = async (title: string) =>
      first(
        await t.db
          .insert(jobs)
          .values({
            organizationId,
            title,
            posting: {
              schemaVersion: JOB_POSTING_VERSION,
              title,
              description: "Proposal mail fixture.",
              hiringOrganization: { name: "matchwire" },
            },
            publishedAt: new Date(),
          })
          .returning(),
      ).id;
    const offered = [await seedJob("A"), await seedJob("B")].map((jobId) => ({
      organizationId,
      provenance: "provided" as const,
      occurredAt: laterAt,
      actorToken: crypto.randomUUID(),
      direction: "job_to_person" as const,
      personToken: person.subjectToken,
      jobId,
      kind: "offered",
    }));
    const [firstOffer] = await t.db.insert(interests).values(offered).returning();
    await publish(firstOffer?.id as string, laterAt);
    const attempts = await t.db.select().from(emailDeliveries);
    const jobsAttempt = attempts.find((attempt) => attempt.id !== termsAttempt?.id);
    await deliverEmail(
      t.db,
      { organizationId: olderOrganizationId, emailDeliveryId: jobsAttempt?.id as string },
      deps(send),
    );
    expect(calls).toHaveLength(2);
    expect(calls[1]?.text).toContain("A company sent you 3 proposals");
  });

  it.each(["en", "zh-Hans"] as const)(
    "sends the latest %s catalog mail to the VERIFIED candidate address",
    async (locale) => {
      const { person, email } = await seedCandidate(locale);
      const attempt = await seedAttempt(person.subjectToken);
      const { send, calls } = fakeSend();
      await deliverEmail(t.db, { organizationId, emailDeliveryId: attempt.id }, deps(send));
      expect(calls).toHaveLength(1);
      expect(calls[0]?.to).toBe(email);
      expect(calls[0]?.from).toBe(SMTP_ENV.MW_SMTP_FROM);
      expect(calls[0]?.subject).toBe(
        notificationMailFor("interview_completed", { locale }).subject,
      );
      expect(calls[0]?.text).not.toContain("http");
      // Multipart: the seam receives the text-derived HTML part alongside text.
      expect(calls[0]?.html).toContain("<!doctype html>");
      const [row] = await t.db.select().from(emailDeliveries);
      expect(row?.deliveredAt).not.toBeNull();
      expect(row?.attempts).toBe(1);
      expect(row?.lastError).toBeNull();
      // A seam that reports nothing leaves no receipt — and is still a success.
      expect(row?.messageId).toBeNull();
      expect(row?.smtpResponse).toBeNull();
    },
  );

  it("an accepted send keeps the transport's Message-ID and reply on the delivery row", async () => {
    const { person } = await seedCandidate();
    const attempt = await seedAttempt(person.subjectToken);
    const messageId = "<0f8b6c1e-2d3a-4b5c-9e7f-1a2b3c4d5e6f@example.com>";
    const response = "250 2b0e7c52-6f0a-4d1e-9a3b-5c8d7e6f4a21";
    let sent = 0;
    const send: SendNotificationMail = async () => {
      sent += 1;
      return { messageId, response, accepted: ["someone"] };
    };
    await deliverEmail(t.db, { organizationId, emailDeliveryId: attempt.id }, deps(send));
    expect(sent).toBe(1);
    const [row] = await t.db.select().from(emailDeliveries);
    expect(row?.deliveredAt).not.toBeNull();
    expect(row?.messageId).toBe(messageId);
    expect(row?.smtpResponse).toBe(response);
  });

  it("the kept reply is one trimmed line cut at 200 characters with every address masked — one across the cut included; the Message-ID is one line cut the same way, unmasked", async () => {
    const { person, email } = await seedCandidate();
    const attempt = await seedAttempt(person.subjectToken);
    // The first address is quoted early; the second starts before the 200th
    // character of the raw reply and ends after it.
    const head = ` \r\n250 2.0.0 Ok: queued for <${email}>\r\nsecond\tline\u0000\n`;
    const response = `${head}${"x".repeat(195 - head.length)} ${email} and a tail ${"y".repeat(300)}`;
    expect(response.indexOf(email, head.length)).toBeLessThan(200);
    expect(response.indexOf(email, head.length) + email.length).toBeGreaterThan(200);
    const send: SendNotificationMail = async () => ({
      messageId: `<id-part\r\n\t${"z".repeat(300)}@example.com>`,
      response,
    });
    await deliverEmail(t.db, { organizationId, emailDeliveryId: attempt.id }, deps(send));
    const [row] = await t.db.select().from(emailDeliveries);
    expect(row?.deliveredAt).not.toBeNull();
    const kept = row?.smtpResponse ?? "";
    expect(kept.startsWith("250 2.0.0 Ok: queued for <[email]> second line ")).toBe(true);
    expect(kept).toHaveLength(200);
    expect(kept).not.toMatch(/[\r\n]/);
    expect(kept).not.toContain("@");
    expect(kept).not.toContain(email.slice(0, email.indexOf("@")));
    expect(kept.match(/\[email\]/g)).toHaveLength(2);
    expect(row?.messageId).toBe(`<id-part ${"z".repeat(191)}`);
  });

  it("a result whose fields are not strings, or shape to nothing, is still ONE accepted send with no receipt", async () => {
    const { person } = await seedCandidate();
    const attempt = await seedAttempt(person.subjectToken);
    let sent = 0;
    const send: SendNotificationMail = async () => {
      sent += 1;
      return sent === 1
        ? { messageId: 42, response: { text: "250 queued" } }
        : { messageId: " \r\n ", response: "\t" };
    };
    await deliverEmail(t.db, { organizationId, emailDeliveryId: attempt.id }, deps(send));
    await seedAttempt((await seedCandidate()).person.subjectToken);
    const pending = (await t.db.select().from(emailDeliveries)).find(
      (row) => row.deliveredAt === null,
    );
    await deliverEmail(
      t.db,
      { organizationId, emailDeliveryId: pending?.id as string },
      deps(send),
    );
    expect(sent).toBe(2);
    const rows = await t.db.select().from(emailDeliveries);
    expect(rows).toHaveLength(2);
    for (const row of rows) {
      expect(row.deliveredAt).not.toBeNull();
      expect(row.messageId).toBeNull();
      expect(row.smtpResponse).toBeNull();
    }
  });

  it("a result that throws when it is read is still ONE accepted send: recorded delivered, no receipt, no throw", async () => {
    const { person } = await seedCandidate();
    const attempt = await seedAttempt(person.subjectToken);
    let sent = 0;
    const send: SendNotificationMail = async () => {
      sent += 1;
      return {
        get messageId(): string {
          throw new Error("unreadable result");
        },
        get response(): string {
          throw new Error("unreadable result");
        },
      };
    };
    await deliverEmail(t.db, { organizationId, emailDeliveryId: attempt.id }, deps(send));
    expect(sent).toBe(1);
    const [row] = await t.db.select().from(emailDeliveries);
    expect(row?.deliveredAt).not.toBeNull();
    expect(row?.attempts).toBe(1);
    expect(row?.lastError).toBeNull();
    expect(row?.messageId).toBeNull();
    expect(row?.smtpResponse).toBeNull();
  });

  it("uses verified candidate auth email even when persons.email differs", async () => {
    const { person, email: verifiedAuthEmail } = await seedCandidate();
    await t.db
      .update(persons)
      .set({ email: "stale-person@example.com" })
      .where(eq(persons.id, person.id));
    expect(resume.basics).not.toHaveProperty("email");

    const attempt = await seedAttempt(person.subjectToken);
    const { send, calls } = fakeSend();
    await deliverEmail(t.db, { organizationId, emailDeliveryId: attempt.id }, deps(send));

    expect(calls).toHaveLength(1);
    expect(calls[0]?.to).toBe(verifiedAuthEmail);
    expect(calls[0]?.to).not.toBe("stale-person@example.com");
  });

  it("re-resolves locale after enqueue and again before a retry", async () => {
    const { person } = await seedCandidate("en");
    const attempt = await seedAttempt(person.subjectToken);
    await setPersonLocale(t.db, { personId: person.id, locale: "ja" });
    const calls: Array<{ subject: string }> = [];
    const send: SendNotificationMail = async (mail) => {
      calls.push(mail);
      if (calls.length === 1) throw new Error("temporary outage");
    };
    await expect(
      deliverEmail(t.db, { organizationId, emailDeliveryId: attempt.id }, deps(send)),
    ).rejects.toThrow(/transient/);
    await setPersonLocale(t.db, { personId: person.id, locale: "zh-Hant" });
    await deliverEmail(t.db, { organizationId, emailDeliveryId: attempt.id }, deps(send, 2));
    expect(calls.map((call) => call.subject)).toEqual([
      notificationMailFor("interview_completed", { locale: "ja" }).subject,
      notificationMailFor("interview_completed", { locale: "zh-Hant" }).subject,
    ]);
  });

  it("fails a defensive unsupported stored value closed to en", async () => {
    const { person } = await seedCandidate("ja");
    const attempt = await seedAttempt(person.subjectToken);
    await t.db.execute(sql`UPDATE persons SET locale = 'de' WHERE id = ${person.id}`);
    const { send, calls } = fakeSend();
    await deliverEmail(t.db, { organizationId, emailDeliveryId: attempt.id }, deps(send));
    expect(calls[0]?.subject).toBe(
      notificationMailFor("interview_completed", { locale: "en" }).subject,
    );
  });

  it("appends the kind's landing URL line when MW_PUBLIC_WEB_URL is set", async () => {
    const { person } = await seedCandidate();
    const attempt = await seedAttempt(person.subjectToken);
    const { send, calls } = fakeSend();
    await deliverEmail(
      t.db,
      { organizationId, emailDeliveryId: attempt.id },
      {
        ...deps(send),
        env: { ...SMTP_ENV, MW_PUBLIC_WEB_URL: "https://app.example.com" },
      },
    );
    expect(calls[0]?.text).toMatch(
      /https:\/\/app\.example\.com\/decisions\/continue\/[0-9a-f-]{36}(\s|$)/,
    );
  });

  it("a connection timeout (no responseCode) stays TRANSIENT: recorded, thrown for retry", async () => {
    const { person } = await seedCandidate();
    const attempt = await seedAttempt(person.subjectToken);
    const timeout = Object.assign(new Error("connection timeout"), {
      code: "ETIMEDOUT",
      command: "CONN",
    });
    const { send } = fakeSend(timeout);
    await expect(
      deliverEmail(t.db, { organizationId, emailDeliveryId: attempt.id }, deps(send)),
    ).rejects.toThrow(/transient/);
    const [row] = await t.db.select().from(emailDeliveries);
    expect(row?.attempts).toBe(1);
    expect(row?.deliveredAt).toBeNull();
    expect(row?.lastError).toContain("connection timeout");
  });

  it("the default transport is built from the URL carrying the timeout parameters", async () => {
    const { person, email } = await seedCandidate();
    const attempt = await seedAttempt(person.subjectToken);
    transport.createTransport.mockClear();
    transport.sendMail.mockClear();
    const receipt = { messageId: "<default-transport@example.com>", response: "250 queued" };
    transport.sendMail.mockResolvedValueOnce(receipt);
    // No injected `send`: deliverEmail falls back to the nodemailer default.
    await deliverEmail(
      t.db,
      { organizationId, emailDeliveryId: attempt.id },
      { env: SMTP_ENV, attempt: 1, maxAttempts: DELIVER_EMAIL_MAX_ATTEMPTS },
    );
    expect(transport.createTransport).toHaveBeenCalledExactlyOnceWith(
      withSmtpTimeouts(SMTP_ENV.MW_SMTP_URL),
    );
    const url = new URL(withSmtpTimeouts(SMTP_ENV.MW_SMTP_URL));
    for (const [option, ms] of Object.entries(SMTP_TIMEOUT_DEFAULTS_MS)) {
      expect(url.searchParams.get(option)).toBe(String(ms));
    }
    expect(transport.sendMail).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({ from: SMTP_ENV.MW_SMTP_FROM, to: email }),
    );
    const [row] = await t.db.select().from(emailDeliveries);
    expect(row?.deliveredAt).not.toBeNull();
    // The default seam hands nodemailer's own result on to the row.
    expect(row?.messageId).toBe(receipt.messageId);
    expect(row?.smtpResponse).toBe(receipt.response);
  });

  it("masks a recipient address echoed by a 5xx refusal before it lands in last_error", async () => {
    const { person, email } = await seedCandidate();
    const attempt = await seedAttempt(person.subjectToken);
    // nodemailer appends the SMTP response to the message; Postfix-style RCPT
    // TO refusals quote the recipient verbatim.
    const refusal = Object.assign(
      new Error(
        `Can't send mail - all recipients were rejected: 550 5.1.1 <${email}>: Recipient address rejected`,
      ),
      { responseCode: 550 },
    );
    const { send } = fakeSend(refusal);
    await deliverEmail(t.db, { organizationId, emailDeliveryId: attempt.id }, deps(send));
    const [row] = await t.db.select().from(emailDeliveries);
    expect(row?.deliveredAt).toBeNull();
    expect(row?.lastError).toContain("550");
    expect(row?.lastError).toContain("<[email]>");
    expect(row?.lastError).not.toContain(email);
    expect(row?.lastError).not.toContain("@example.com");
    expect(row?.messageId).toBeNull();
    expect(row?.smtpResponse).toBeNull();
  });

  it("masks a recipient address echoed by a TRANSIENT failure too — the mask covers the whole failure branch", async () => {
    const { person, email } = await seedCandidate();
    const attempt = await seedAttempt(person.subjectToken);
    const reply = `451 4.7.1 <${email}>: Greylisted, try again later`;
    const { send } = fakeSend(
      Object.assign(new Error(reply), { responseCode: 451, response: reply, rejected: [email] }),
    );
    const thrown = await deliverEmail(
      t.db,
      { organizationId, emailDeliveryId: attempt.id },
      deps(send),
    ).then(
      () => undefined,
      (error: unknown) => error,
    );
    expect(thrown).toBeInstanceOf(Error);
    // The queue library keeps the message and the stack: the whole error is read.
    expect(inspect(thrown, { depth: null, showHidden: true })).not.toContain(email);
    expect((thrown as Error).message).toBe(
      "transient email delivery failure: 451 4.7.1 <[email]>: Greylisted, try again later",
    );
    const [row] = await t.db.select().from(emailDeliveries);
    expect(row?.deliveredAt).toBeNull();
    expect(row?.lastError).toContain("451");
    expect(row?.lastError).toContain("[email]");
    expect(row?.lastError).not.toContain(email);
    expect(row?.messageId).toBeNull();
    expect(row?.smtpResponse).toBeNull();
  });

  it("a permanent 5xx refusal fires the onSendFailure seam with the error and delivery id", async () => {
    const { person } = await seedCandidate();
    const attempt = await seedAttempt(person.subjectToken);
    const refusal = Object.assign(new Error("550 mailbox unavailable"), { responseCode: 550 });
    const { send } = fakeSend(refusal);
    const onSendFailure = vi.fn();
    await deliverEmail(
      t.db,
      { organizationId, emailDeliveryId: attempt.id },
      { ...deps(send), onSendFailure },
    );
    expect(onSendFailure).toHaveBeenCalledExactlyOnceWith(refusal, attempt.id);
  });

  it("the LAST transient attempt (budget exhausted) fires onSendFailure", async () => {
    const { person } = await seedCandidate();
    const attempt = await seedAttempt(person.subjectToken);
    const failure = new Error("timeout");
    const { send } = fakeSend(failure);
    const onSendFailure = vi.fn();
    await deliverEmail(
      t.db,
      { organizationId, emailDeliveryId: attempt.id },
      { ...deps(send, DELIVER_EMAIL_MAX_ATTEMPTS), onSendFailure },
    );
    expect(onSendFailure).toHaveBeenCalledExactlyOnceWith(failure, attempt.id);
  });

  it("a transient failure with retries left does NOT fire onSendFailure (job:error owns it)", async () => {
    const { person } = await seedCandidate();
    const attempt = await seedAttempt(person.subjectToken);
    const { send } = fakeSend(new Error("connect ECONNREFUSED"));
    const onSendFailure = vi.fn();
    await expect(
      deliverEmail(
        t.db,
        { organizationId, emailDeliveryId: attempt.id },
        { ...deps(send), onSendFailure },
      ),
    ).rejects.toThrow(/transient/);
    expect(onSendFailure).not.toHaveBeenCalled();
  });

  it("pre-send permanent skips do NOT fire onSendFailure (no send was attempted)", async () => {
    const { person } = await seedCandidate();
    const attempt = await seedAttempt(person.subjectToken);
    const onSendFailure = vi.fn();
    // SMTP unset at send time: fail-closed skip, not a send failure.
    const { send, calls } = fakeSend();
    await deliverEmail(
      t.db,
      { organizationId, emailDeliveryId: attempt.id },
      { ...deps(send), env: { MW_SMTP_FROM: SMTP_ENV.MW_SMTP_FROM }, onSendFailure },
    );
    // Unresolvable recipient: same skip band.
    await deletePerson(t.db, person.id);
    await deliverEmail(
      t.db,
      { organizationId, emailDeliveryId: attempt.id },
      { ...deps(send), onSendFailure },
    );
    expect(calls).toHaveLength(0);
    expect(onSendFailure).not.toHaveBeenCalled();
  });

  it("an ERASED recipient is a fail-closed permanent skip: nothing sent, no throw", async () => {
    const { person } = await seedCandidate();
    const attempt = await seedAttempt(person.subjectToken);
    await deletePerson(t.db, person.id);
    const { send, calls } = fakeSend();
    await deliverEmail(t.db, { organizationId, emailDeliveryId: attempt.id }, deps(send));
    expect(calls).toHaveLength(0);
    const [row] = await t.db.select().from(emailDeliveries);
    expect(row?.deliveredAt).toBeNull();
    expect(row?.lastError).toContain("no longer resolves");
  });

  it("permanently skips newly suppressed recipients without sending or throwing (AC13)", async () => {
    const { person, email } = await seedCandidate();
    // The bounce verdict lands BETWEEN enqueue and dispatch — the enqueue-time
    // participation check saw a clean address; send time is the truth.
    const attempt = await seedAttempt(person.subjectToken);
    await recordEmailSuppression(t.db, {
      email,
      reason: "hard_bounce",
      source: "resend",
      eventAt: new Date(),
    });
    const { send, calls } = fakeSend();
    await deliverEmail(t.db, { organizationId, emailDeliveryId: attempt.id }, deps(send));
    expect(calls).toHaveLength(0);
    const [row] = await t.db.select().from(emailDeliveries);
    expect(row?.deliveredAt).toBeNull();
    expect(row?.lastError).toContain("suppression ledger");
  });

  it("an already-delivered row is an idempotent no-op (at-least-once re-run)", async () => {
    const { person } = await seedCandidate();
    const attempt = await seedAttempt(person.subjectToken);
    const { send, calls } = fakeSend();
    await deliverEmail(t.db, { organizationId, emailDeliveryId: attempt.id }, deps(send));
    await deliverEmail(t.db, { organizationId, emailDeliveryId: attempt.id }, deps(send));
    expect(calls).toHaveLength(1);
    const [row] = await t.db
      .select()
      .from(emailDeliveries)
      .where(eq(emailDeliveries.id, attempt.id));
    expect(row?.attempts).toBe(1);
  });
});

describe("deliver-email worker — interview reminders", () => {
  const startsAt = futureSlotStart(7);

  /** A confirmed candidacy-parented slot (the leanest seed) for the person. */
  async function seedConfirmedSlot(personId: string) {
    const job = first(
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
    );
    const applied = await openCandidacyForTest(t.db, { personId, jobId: job.id });
    return first(
      await t.db
        .insert(interviewSlots)
        .values({
          organizationId: organizationId,
          candidacyId: applied.candidacy.id,
          startsAt,
          status: "confirmed",
          confirmedAt: new Date(),
        })
        .returning(),
    );
  }

  /** Publish one reminder through the email channel; return the attempt row (the slot re-reads by dedupe key). */
  async function seedReminderAttempt(recipientToken: string, slotId: string, candidacyRef: string) {
    await publishNotification(
      t.db,
      {
        schemaVersion: NOTIFICATION_EVENT_VERSION,
        addressedTo: "candidate",
        kind: "interview_reminder",
        organizationId: organizationId,
        recipientToken,
        subject: { kind: "candidacy", ref: candidacyRef },
        dedupeKey: `interview_reminder:${slotId}:24h`,
        occurredAt: new Date(startsAt.getTime() - 24 * 60 * 60 * 1000),
      },
      [createEmailChannel(() => t.db, SMTP_ENV)],
    );
    return first(await t.db.select().from(emailDeliveries));
  }

  it("re-reads the slot at send time and formats the start in the recipient's zone — from a job that carries another organization's id", async () => {
    const { person } = await seedCandidate("ja");
    await setPersonTimeZone(t.db, { personId: person.id, timeZone: "Asia/Tokyo" });
    const slot = await seedConfirmedSlot(person.id);
    const attempt = await seedReminderAttempt(person.subjectToken, slot.id, slot.candidacyId);
    const { send, calls } = fakeSend();
    // Foreign payload axis: the slot re-read must anchor on the dedupe key's
    // slot ref, or this reminder would permanent-skip for every non-oldest
    // organization.
    await deliverEmail(
      t.db,
      { organizationId: olderOrganizationId, emailDeliveryId: attempt.id },
      deps(send),
    );
    expect(calls).toHaveLength(1);
    const formatted = formatInterviewStartTime(startsAt, "Asia/Tokyo", "ja");
    expect(formatted).toContain("14:00");
    expect(calls[0]?.subject).toBe(interviewReminderMail(formatted, { locale: "ja" }).subject);
    expect(calls[0]?.text).toContain(formatted);
  });

  it("labels UTC explicitly when the recipient has no zone", async () => {
    const { person } = await seedCandidate("en");
    const slot = await seedConfirmedSlot(person.id);
    const attempt = await seedReminderAttempt(person.subjectToken, slot.id, slot.candidacyId);
    const { send, calls } = fakeSend();
    await deliverEmail(t.db, { organizationId, emailDeliveryId: attempt.id }, deps(send));
    expect(calls[0]?.text).toContain("05:00");
    expect(calls[0]?.text).toContain("UTC");
  });

  it("a slot cancelled since the scan is a fail-closed permanent skip: nothing sent, no throw", async () => {
    const { person } = await seedCandidate("en");
    const slot = await seedConfirmedSlot(person.id);
    const attempt = await seedReminderAttempt(person.subjectToken, slot.id, slot.candidacyId);
    await t.db
      .update(interviewSlots)
      .set({ status: "cancelled", cancelledAt: new Date() })
      .where(eq(interviewSlots.id, slot.id));
    const { send, calls } = fakeSend();
    await deliverEmail(t.db, { organizationId, emailDeliveryId: attempt.id }, deps(send));
    expect(calls).toHaveLength(0);
    const [row] = await t.db.select().from(emailDeliveries);
    expect(row?.deliveredAt).toBeNull();
    expect(row?.lastError).toContain("no longer in its eligible state");
  });

  it("a slot that has already begun is the same permanent skip — no reminder after the interview started", async () => {
    const { person } = await seedCandidate("en");
    const slot = await seedConfirmedSlot(person.id);
    const attempt = await seedReminderAttempt(person.subjectToken, slot.id, slot.candidacyId);
    await t.db
      .update(interviewSlots)
      .set({ startsAt: new Date(Date.now() - 60 * 60 * 1000) })
      .where(eq(interviewSlots.id, slot.id));
    const { send, calls } = fakeSend();
    await deliverEmail(t.db, { organizationId, emailDeliveryId: attempt.id }, deps(send));
    expect(calls).toHaveLength(0);
    const [row] = await t.db.select().from(emailDeliveries);
    expect(row?.deliveredAt).toBeNull();
    expect(row?.lastError).toContain("no longer in its eligible state");
  });
});

describe("deliver-email worker — interview slot nudges", () => {
  const startsAt = futureSlotStart(7);

  /** A proposed candidacy-parented slot (the leanest seed) for the person. */
  async function seedProposedSlot(personId: string, candidateResponse: "accepted" | null = null) {
    const job = first(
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
    );
    const applied = await openCandidacyForTest(t.db, { personId, jobId: job.id });
    return first(
      await t.db
        .insert(interviewSlots)
        .values({
          organizationId: organizationId,
          candidacyId: applied.candidacy.id,
          startsAt,
          status: "proposed",
          candidateResponse,
          ...(candidateResponse !== null && { respondedAt: new Date() }),
        })
        .returning(),
    );
  }

  /** Publish one nudge through the email channel; return the attempt row this
   * nudge created, found by its dedupe key — `first` throws when the channel
   * queued nothing, so a neighbour's row never stands in for it. */
  async function seedNudgeAttempt(
    kind: "interview_slot_response_nudge" | "interview_slot_confirmation_nudge",
    recipientToken: string,
    slotId: string,
  ) {
    await publishNotification(
      t.db,
      {
        schemaVersion: NOTIFICATION_EVENT_VERSION,
        addressedTo: kind === "interview_slot_response_nudge" ? "candidate" : "staff",
        kind,
        organizationId: organizationId,
        recipientToken,
        subject: { kind: "candidacy", ref: crypto.randomUUID() },
        dedupeKey: `${kind}:${slotId}:24h`,
        occurredAt: new Date(startsAt.getTime() - 24 * 60 * 60 * 1000),
      },
      [createEmailChannel(() => t.db, SMTP_ENV)],
    );
    return first(
      await t.db
        .select({ id: emailDeliveries.id })
        .from(emailDeliveries)
        .innerJoin(
          notificationDeliveries,
          eq(notificationDeliveries.id, emailDeliveries.notificationDeliveryId),
        )
        .where(eq(notificationDeliveries.dedupeKey, `${kind}:${slotId}:24h`)),
    );
  }

  it("re-reads the slot at send time and renders the nudge with the start in the recipient's zone (AC12) — from a job that carries another organization's id", async () => {
    const { person } = await seedCandidate("ja");
    await setPersonTimeZone(t.db, { personId: person.id, timeZone: "Asia/Tokyo" });
    const slot = await seedProposedSlot(person.id);
    const attempt = await seedNudgeAttempt(
      "interview_slot_response_nudge",
      person.subjectToken,
      slot.id,
    );
    const { send, calls } = fakeSend();
    // Foreign payload axis: the slot re-read must anchor on the dedupe key's
    // slot ref, or the nudge would permanent-skip for every non-oldest
    // organization.
    await deliverEmail(
      t.db,
      { organizationId: olderOrganizationId, emailDeliveryId: attempt.id },
      deps(send),
    );
    expect(calls).toHaveLength(1);
    const formatted = formatInterviewStartTime(startsAt, "Asia/Tokyo", "ja");
    expect(calls[0]?.subject).toBe(
      interviewSlotNudgeMail("interview_slot_response_nudge", formatted, { locale: "ja" }).subject,
    );
    expect(calls[0]?.text).toContain(formatted);
  });

  it.each([
    ["interview_slot_response_nudge", "withdrawn", false],
    ["interview_slot_confirmation_nudge", "withdrawn", false],
    ["interview_slot_response_nudge", "confirmed", true],
    ["interview_slot_confirmation_nudge", "confirmed", false],
    ["interview_slot_confirmation_nudge", "decided", true],
    ["interview_slot_confirmation_nudge", "unrelated", true],
  ] as const)(
    "rechecks %s after a change to the candidacy or another slot (%s)",
    async (kind, change, eligible) => {
      const { person } = await seedCandidate();
      const response = kind === "interview_slot_response_nudge";
      const recipient = response ? person : (await seedStaff()).person;
      const slot = await seedProposedSlot(person.id, response ? null : "accepted");
      const attempt = await seedNudgeAttempt(kind, recipient.subjectToken, slot.id);
      const history = () =>
        t.db
          .select()
          .from(notificationDeliveries)
          .where(eq(notificationDeliveries.dedupeKey, `${kind}:${slot.id}:24h`));
      const original = await history();
      expect(original).toHaveLength(1);
      if (change === "withdrawn") {
        await transitionCandidacy(t.db, staffRecordViewer({ organizationId }), {
          candidacyId: slot.candidacyId,
          to: "withdrawn",
          actorToken: person.subjectToken,
        });
      } else {
        const other = change === "unrelated" ? await seedProposedSlot(person.id) : slot;
        await t.db.insert(interviewSlots).values({
          organizationId,
          candidacyId: other.candidacyId,
          startsAt: change === "decided" ? new Date(Date.now() - 86_400_000) : futureSlotStart(8),
          status: "confirmed",
          candidateResponse: "accepted",
          confirmedAt: new Date(),
          ...(change === "decided" && {
            employerVerdict: "passed" as const,
            employerVerdictAt: new Date(),
          }),
        });
      }
      const { send, calls } = fakeSend();
      await deliverEmail(t.db, { organizationId, emailDeliveryId: attempt.id }, deps(send));
      expect(calls).toHaveLength(eligible ? 1 : 0);
      if (!eligible) {
        const row = first(
          await t.db.select().from(emailDeliveries).where(eq(emailDeliveries.id, attempt.id)),
        );
        expect(row.deliveredAt).toBeNull();
        expect(row.lastError).toContain("no longer in its eligible state");
        expect(await history()).toEqual(original);
      }
    },
  );

  it("a slot that left the re-pinned state since the scan is a fail-closed permanent skip (AC12)", async () => {
    // Response nudge whose slot got a response: no longer unresponded.
    const { person } = await seedCandidate("en");
    const responded = await seedProposedSlot(person.id);
    const respondedAttempt = await seedNudgeAttempt(
      "interview_slot_response_nudge",
      person.subjectToken,
      responded.id,
    );
    await t.db
      .update(interviewSlots)
      .set({ candidateResponse: "accepted", respondedAt: new Date() })
      .where(eq(interviewSlots.id, responded.id));
    const { send, calls } = fakeSend();
    await deliverEmail(t.db, { organizationId, emailDeliveryId: respondedAttempt.id }, deps(send));
    expect(calls).toHaveLength(0);
    const [respondedRow] = await t.db
      .select()
      .from(emailDeliveries)
      .where(eq(emailDeliveries.id, respondedAttempt.id));
    expect(respondedRow?.deliveredAt).toBeNull();
    expect(respondedRow?.lastError).toContain("no longer in its eligible state");

    // Confirmation nudge whose slot got confirmed: no longer proposed. Only
    // staff, never the candidate, receive this kind.
    const confirmed = await seedProposedSlot(person.id, "accepted");
    const { person: staff } = await seedStaff();
    const confirmedAttempt = await seedNudgeAttempt(
      "interview_slot_confirmation_nudge",
      staff.subjectToken,
      confirmed.id,
    );
    await t.db
      .update(interviewSlots)
      .set({ status: "confirmed", confirmedAt: new Date() })
      .where(eq(interviewSlots.id, confirmed.id));
    await deliverEmail(t.db, { organizationId, emailDeliveryId: confirmedAttempt.id }, deps(send));
    expect(calls).toHaveLength(0);
    const [confirmedRow] = await t.db
      .select()
      .from(emailDeliveries)
      .where(eq(emailDeliveries.id, confirmedAttempt.id));
    expect(confirmedRow?.deliveredAt).toBeNull();
    expect(confirmedRow?.lastError).toContain("no longer in its eligible state");
  });
});

function expectLineFollowsStartLine(text: string, line: string) {
  const lines = text.split("\n");
  const startIndex = lines.findIndex((candidate) => candidate.startsWith("開始予定: "));
  expect(lines[startIndex + 1]).toBe(line);
}

describe("deliver-email worker — interview slot ICS attachment", () => {
  const startsAt = futureSlotStart(9);
  const endsAt = new Date(startsAt.getTime() + 60 * 60 * 1000);
  const confirmedAt = new Date("2026-07-20T09:30:00.000Z");

  async function seedJobRow(title = "Founding Engineer") {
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
    );
  }

  async function seedCandidacyConfirmedSlot(
    personId: string,
    overrides: { contact?: JobContact; postingContact?: JobContact } = {},
  ) {
    const job = await seedJobRow();
    if (overrides.postingContact !== undefined) {
      await t.db
        .update(jobs)
        .set({ posting: { ...job.posting, contact: overrides.postingContact } })
        .where(eq(jobs.id, job.id));
    }
    const applied = await openCandidacyForTest(t.db, { personId, jobId: job.id });
    const slot = first(
      await t.db
        .insert(interviewSlots)
        .values({
          organizationId,
          candidacyId: applied.candidacy.id,
          startsAt,
          endsAt,
          status: "confirmed",
          confirmedAt,
          ...(overrides.contact !== undefined && { contact: overrides.contact }),
        })
        .returning(),
    );
    return { slot, job, candidacyId: applied.candidacy.id };
  }

  /** Publish one schedule-updated leg (`<slotId>:<status>` dedupe); return the attempt row. */
  async function seedScheduleAttempt(
    recipientToken: string,
    slotId: string,
    status: "proposed" | "confirmed" | "cancelled",
  ) {
    await publishNotification(
      t.db,
      {
        schemaVersion: NOTIFICATION_EVENT_VERSION,
        addressedTo: "candidate",
        kind: "interview_schedule_updated",
        organizationId,
        recipientToken,
        subject: { kind: "candidacy", ref: crypto.randomUUID() },
        dedupeKey: `${slotId}:${status}`,
        occurredAt: new Date(),
      },
      [createEmailChannel(() => t.db, SMTP_ENV)],
    );
    const rows = await t.db.select().from(emailDeliveries);
    const row = rows.at(-1);
    if (row === undefined) throw new Error("no email delivery row");
    return row;
  }

  /** The HTML part's embedded application/ld+json object, or null without one. */
  function mailJsonLd(html: string | undefined): Record<string, unknown> | null {
    const match = html?.match(/<script type="application\/ld\+json">(.*?)<\/script>/s);
    return match?.[1] === undefined ? null : (JSON.parse(match[1]) as Record<string, unknown>);
  }

  it("a :confirmed delivery attaches a METHOD:REQUEST invitation addressed to the recipient, with the EventReservation JSON-LD — from a job that carries another organization's id", async () => {
    const { person, email } = await seedCandidate("ja");
    await setPersonTimeZone(t.db, { personId: person.id, timeZone: "Asia/Tokyo" });
    const { slot, job } = await seedCandidacyConfirmedSlot(person.id);
    const attempt = await seedScheduleAttempt(person.subjectToken, slot.id, "confirmed");
    const { send, calls } = fakeSend();
    // Foreign payload axis: the ICS facts re-read must anchor on the dedupe
    // key's slot ref, or the attachment would silently drop for every
    // non-oldest organization.
    await deliverEmail(
      t.db,
      { organizationId: olderOrganizationId, emailDeliveryId: attempt.id },
      {
        ...deps(send),
        env: { ...SMTP_ENV, MW_PUBLIC_WEB_URL: " https://app.example.com/prefix?q=1#room " },
      },
    );
    expect(calls).toHaveLength(1);
    const formatted = formatInterviewStartTime(startsAt, "Asia/Tokyo", "ja");
    expect(formatted).toContain("14:00");
    expect(calls[0]?.subject).toBe(
      interviewScheduleConfirmedMail(formatted, { locale: "ja" }).subject,
    );
    expect(calls[0]?.text).toContain(formatted);
    // Three-part coexistence: html rides next to text AND the ICS attachment.
    expect(calls[0]?.html).toContain("<!doctype html>");
    const ical = calls[0]?.icalEvent;
    expect(ical?.method).toBe("REQUEST");
    expect(ical?.filename).toBe(INTERVIEW_SLOT_ICS_FILENAME);
    const unfolded = ical?.content.replaceAll("\r\n ", "") ?? "";
    expect(unfolded).toContain("METHOD:REQUEST");
    expect(unfolded).toContain("STATUS:CONFIRMED");
    expect(unfolded).toContain(`UID:mw-slot-${slot.id}@matchwire`);
    expect(unfolded).toContain(`DTSTART:${icsUtcStamp(startsAt)}`);
    expect(unfolded).toContain(`DTEND:${icsUtcStamp(endsAt)}`);
    expect(unfolded).toContain("DTSTAMP:20260720T093000Z");
    // The organizer derives from MW_SMTP_FROM ("matchwire <noreply@…>");
    // the attendee is THIS delivery's own recipient address.
    expect(unfolded).toContain('ORGANIZER;CN="matchwire":mailto:noreply@example.com');
    expect(unfolded).toContain(
      `ATTENDEE;ROLE=REQ-PARTICIPANT;PARTSTAT=NEEDS-ACTION;RSVP=TRUE:mailto:${email}`,
    );
    // Japanese interview terminology with the candidate-facing pair.
    expect(unfolded).toContain("SUMMARY:面接: mail worker organizationのFounding Engineer");
    // The candidate's room link rides in URL and in the description.
    expect(unfolded).toContain(`URL:https://app.example.com/engagements/${job.id}`);
    expect(unfolded).toContain(
      `DESCRIPTION:確定した日程はmatchwireで確認できます。\\nhttps://app.example.com/engagements/${job.id}`,
    );
    // AC7: the HTML part's JSON-LD mirrors the ICS materials.
    const jsonLd = mailJsonLd(calls[0]?.html);
    expect(jsonLd?.["@type"]).toBe("EventReservation");
    expect(jsonLd?.reservationStatus).toBe("https://schema.org/ReservationConfirmed");
    expect(jsonLd?.reservationNumber).toBe(`mw-slot-${slot.id}@matchwire`);
    expect(jsonLd?.underName).toEqual({ "@type": "Person", name: "Taro Candidate" });
    expect(jsonLd?.reservationFor).toEqual({
      "@type": "Event",
      name: "面接: mail worker organizationのFounding Engineer",
      startDate: startsAt.toISOString(),
      endDate: endsAt.toISOString(),
      location: {
        "@type": "VirtualLocation",
        url: `https://app.example.com/engagements/${job.id}`,
      },
    });
    const [row] = await t.db.select().from(emailDeliveries);
    expect(row?.deliveredAt).not.toBeNull();
  });

  it("ADR-0217: the :confirmed mail and its ICS DESCRIPTION carry the resolved day-of contact — the slot's own over the posting's, the posting's when the slot states none, nothing when neither — and the JSON-LD never does", async () => {
    const own = {
      phone: "090-1234-5678",
      email: "interviewer@example.com",
      note: "Interviewer line",
    };
    const postingContact = { phone: "03-1234-5678" };
    const cases: Array<[Parameters<typeof seedCandidacyConfirmedSlot>[1], string | null]> = [
      [
        { contact: own, postingContact },
        "090-1234-5678 / interviewer@example.com (Interviewer line)",
      ],
      [{ postingContact }, "03-1234-5678"],
      [{}, null],
    ];
    for (const [overrides, expected] of cases) {
      const { person } = await seedCandidate("ja");
      await setPersonTimeZone(t.db, { personId: person.id, timeZone: "Asia/Tokyo" });
      const { slot, job } = await seedCandidacyConfirmedSlot(person.id, overrides);
      const attempt = await seedScheduleAttempt(person.subjectToken, slot.id, "confirmed");
      const { send, calls } = fakeSend();
      await deliverEmail(
        t.db,
        { organizationId, emailDeliveryId: attempt.id },
        { ...deps(send), env: { ...SMTP_ENV, MW_PUBLIC_WEB_URL: "https://app.example.com" } },
      );
      expect(calls).toHaveLength(1);
      const text = calls[0]?.text ?? "";
      const unfolded = calls[0]?.icalEvent?.content.replaceAll("\r\n ", "") ?? "";
      if (expected === null) {
        expect(text).not.toContain("先方の当日連絡先");
        expect(unfolded).not.toContain("先方の当日連絡先");
      } else {
        const line = `先方の当日連絡先: ${expected}`;
        // The mail: the line follows the start line.
        expectLineFollowsStartLine(text, line);
        // The ICS: the same line in DESCRIPTION, after the sentence and before
        // the room link — readable through the RFC folding and escaping
        // (`icsEscape` turns the newline into `\\n`).
        expect(unfolded).toContain(
          `DESCRIPTION:確定した日程はmatchwireで確認できます。\\n${line.replaceAll(",", "\\,")}\\nhttps://app.example.com/engagements/${job.id}`,
        );
      }
      // The reservation shadow is built from the same materials minus the contact.
      expect(JSON.stringify(mailJsonLd(calls[0]?.html))).not.toContain("当日連絡先");
      expect(JSON.stringify(mailJsonLd(calls[0]?.html))).not.toContain("interviewer@example.com");
      if (overrides?.contact === undefined) continue;
      // The CANCEL object retracts the event and names nobody to call: the
      // stated contact stays off the cancellation mail and its attachment.
      await t.db
        .update(interviewSlots)
        .set({ status: "cancelled", cancelledAt: new Date() })
        .where(eq(interviewSlots.id, slot.id));
      const cancelAttempt = await seedScheduleAttempt(person.subjectToken, slot.id, "cancelled");
      const { send: sendCancel, calls: cancelCalls } = fakeSend();
      await deliverEmail(
        t.db,
        { organizationId, emailDeliveryId: cancelAttempt.id },
        {
          ...deps(sendCancel),
          env: { ...SMTP_ENV, MW_PUBLIC_WEB_URL: "https://app.example.com" },
        },
      );
      expect(cancelCalls[0]?.icalEvent?.method).toBe("CANCEL");
      const cancelUnfolded = cancelCalls[0]?.icalEvent?.content.replaceAll("\r\n ", "") ?? "";
      expect(cancelUnfolded).not.toContain("当日連絡先");
      expect(cancelUnfolded).not.toContain("interviewer@example.com");
      expect(cancelCalls[0]?.text).not.toContain("当日連絡先");
    }
  });

  it("AC4: uses the standard Japanese interview term and omits the URL property without a web URL", async () => {
    const { person } = await seedCandidate("ja");
    const { slot } = await seedCandidacyConfirmedSlot(person.id);
    const attempt = await seedScheduleAttempt(person.subjectToken, slot.id, "confirmed");
    const { send, calls } = fakeSend();
    await deliverEmail(t.db, { organizationId, emailDeliveryId: attempt.id }, deps(send));
    const unfolded = calls[0]?.icalEvent?.content.replaceAll("\r\n ", "") ?? "";
    expect(unfolded).toContain("SUMMARY:面接: mail worker organizationのFounding Engineer");
    // No web URL configured: no URL property, description stands alone.
    expect(unfolded).not.toContain("URL:");
  });

  it("a once-confirmed slot's :cancelled delivery attaches METHOD:CANCEL under the SAME UID and the cancelled JSON-LD", async () => {
    const { person } = await seedCandidate("en");
    const { slot } = await seedCandidacyConfirmedSlot(person.id);
    // First distribute the confirmation, then cancel (the cancel keeps
    // confirmedAt and stamps no cancelledAt here, so updatedAt is the cancel instant).
    const confirmedAttempt = await seedScheduleAttempt(person.subjectToken, slot.id, "confirmed");
    const { send, calls } = fakeSend();
    await deliverEmail(t.db, { organizationId, emailDeliveryId: confirmedAttempt.id }, deps(send));
    // clock-free: DTSTAMP derives from an explicit updatedAt update without reading the clock
    const cancelInstant = new Date("2026-08-05T00:00:00.000Z");
    await t.db
      .update(interviewSlots)
      .set({ status: "cancelled", updatedAt: cancelInstant })
      .where(eq(interviewSlots.id, slot.id));
    const cancelledAttempt = await seedScheduleAttempt(person.subjectToken, slot.id, "cancelled");
    await deliverEmail(
      t.db,
      { organizationId, emailDeliveryId: cancelledAttempt.id },
      {
        ...deps(send),
        env: { ...SMTP_ENV, MW_PUBLIC_WEB_URL: "invalid" },
      },
    );
    expect(calls).toHaveLength(2);
    const confirmedIcs = calls[0]?.icalEvent;
    const cancelledIcs = calls[1]?.icalEvent;
    expect(cancelledIcs?.method).toBe("CANCEL");
    const unfolded = cancelledIcs?.content.replaceAll("\r\n ", "") ?? "";
    expect(unfolded).toContain("METHOD:CANCEL");
    expect(unfolded).toContain(`DTSTAMP:${icsUtcStamp(cancelInstant)}`);
    expect(unfolded).not.toContain("URL:");
    expect(unfolded).not.toContain("/engagements/");
    expect(calls[1]?.text).not.toContain("invalid/");
    expect(calls[1]?.html).not.toContain("<a ");
    // Same UID as the confirmation's attachment — the import supersedes it.
    const uidOf = (content: string | undefined) =>
      content?.replaceAll("\r\n ", "").match(/^UID:(.+)$/m)?.[1];
    expect(uidOf(cancelledIcs?.content)).toBeDefined();
    expect(uidOf(cancelledIcs?.content)).toBe(uidOf(confirmedIcs?.content));
    // AC8: the cancel mail's JSON-LD flips to ReservationCancelled.
    const jsonLd = mailJsonLd(calls[1]?.html);
    expect(jsonLd?.["@type"]).toBe("EventReservation");
    expect(jsonLd?.reservationFor).not.toHaveProperty("location");
    expect(jsonLd?.reservationStatus).toBe("https://schema.org/ReservationCancelled");
    expect(jsonLd?.reservationNumber).toBe(`mw-slot-${slot.id}@matchwire`);
  });

  it("an interview_cancelled delivery mails the cancellation sentence — when, with whom, who — with METHOD:CANCEL under the same UID, DTSTAMP = the recorded cancelled_at, the cancel sentence in the calendar description, and the cancelled JSON-LD", async () => {
    const { person } = await seedCandidate("ja");
    await setPersonTimeZone(t.db, { personId: person.id, timeZone: "Asia/Tokyo" });
    const { slot, job, candidacyId } = await seedCandidacyConfirmedSlot(person.id);
    const confirmedAttempt = await seedScheduleAttempt(person.subjectToken, slot.id, "confirmed");
    const { send, calls } = fakeSend();
    await deliverEmail(
      t.db,
      { organizationId, emailDeliveryId: confirmedAttempt.id },
      { ...deps(send), env: { ...SMTP_ENV, MW_PUBLIC_WEB_URL: "https://app.example.com" } },
    );
    // clock-free: DTSTAMP derives from the explicitly updated record timestamp without reading the clock
    const cancelledAt = new Date("2026-08-05T00:00:00.000Z");
    await t.db
      .update(interviewSlots)
      .set({ status: "cancelled", updatedAt: cancelledAt, cancelledAt, cancelledBy: "employer" })
      .where(eq(interviewSlots.id, slot.id));
    await publishNotification(
      t.db,
      {
        schemaVersion: NOTIFICATION_EVENT_VERSION,
        addressedTo: "candidate",
        kind: "interview_cancelled",
        organizationId,
        recipientToken: person.subjectToken,
        // The real candidacy: the landing resolves the job's room through it.
        subject: { kind: "candidacy", ref: candidacyId },
        dedupeKey: `${slot.id}:cancelled`,
        occurredAt: cancelledAt,
      },
      [createEmailChannel(() => t.db, SMTP_ENV)],
    );
    const cancelledAttempt = (await t.db.select().from(emailDeliveries)).at(-1);
    if (cancelledAttempt === undefined) throw new Error("no email delivery row");
    await deliverEmail(
      t.db,
      { organizationId, emailDeliveryId: cancelledAttempt.id },
      { ...deps(send), env: { ...SMTP_ENV, MW_PUBLIC_WEB_URL: "https://app.example.com" } },
    );
    expect(calls).toHaveLength(2);
    const formatted = formatInterviewStartTime(startsAt, "Asia/Tokyo", "ja");
    const expected = interviewCancelledMail(
      { startsAt: formatted, organizationName: "mail worker organization" },
      { locale: "ja" },
    );
    expect(calls[1]?.subject).toBe("面談が取り消されました");
    expect(calls[1]?.text.split("\n")[0]).toBe(expected.text.split("\n")[0]);
    expect(calls[1]?.text).toContain(formatted);
    expect(calls[1]?.text).toContain(`https://app.example.com/engagements/${job.id}`);
    const cancelledIcs = calls[1]?.icalEvent;
    expect(cancelledIcs?.method).toBe("CANCEL");
    const unfolded = cancelledIcs?.content.replaceAll("\r\n ", "") ?? "";
    expect(unfolded).toContain("METHOD:CANCEL");
    expect(unfolded).toContain(`DTSTAMP:${icsUtcStamp(cancelledAt)}`);
    expect(unfolded).toContain("この面談は取り消されました。次の日程は会社から届きます。");
    expect(unfolded).not.toContain("確定した日程はmatchwireで確認できます。");
    const uidOf = (content: string | undefined) =>
      content?.replaceAll("\r\n ", "").match(/^UID:(.+)$/m)?.[1];
    expect(uidOf(cancelledIcs?.content)).toBe(uidOf(calls[0]?.icalEvent?.content));
    expect(mailJsonLd(calls[1]?.html)?.reservationStatus).toBe(
      "https://schema.org/ReservationCancelled",
    );
  });

  it("AC6: a never-confirmed cancel and a :proposed delivery send attachment-less, unchanged", async () => {
    const { person } = await seedCandidate("en");
    const { slot } = await seedCandidacyConfirmedSlot(person.id);
    // Rewrite to a propose→cancel history: no confirmation ever existed.
    await t.db
      .update(interviewSlots)
      .set({ status: "cancelled", confirmedAt: null, cancelledAt: new Date() })
      .where(eq(interviewSlots.id, slot.id));
    const cancelled = await seedScheduleAttempt(person.subjectToken, slot.id, "cancelled");
    const { send, calls } = fakeSend();
    await deliverEmail(t.db, { organizationId, emailDeliveryId: cancelled.id }, deps(send));
    expect(calls).toHaveLength(1);
    expect(calls[0]?.icalEvent).toBeUndefined();
    // The ICS and the JSON-LD share one gate — the plain
    // fallback mail carries neither.
    expect(mailJsonLd(calls[0]?.html)).toBeNull();
    expect(calls[0]?.subject).toBe(
      notificationMailFor("interview_schedule_updated", { locale: "en" }).subject,
    );

    // :proposed never attaches (the propose leg of the same kind).
    const { person: other } = await seedCandidate("en");
    const { candidacyId } = await seedCandidacyConfirmedSlot(other.id);
    const proposed = first(
      await t.db
        .insert(interviewSlots)
        .values({
          organizationId,
          candidacyId,
          startsAt,
          status: "proposed",
        })
        .returning(),
    );
    const proposedAttempt = await seedScheduleAttempt(other.subjectToken, proposed.id, "proposed");
    const { send: proposedSend, calls: proposedCalls } = fakeSend();
    await deliverEmail(
      t.db,
      { organizationId, emailDeliveryId: proposedAttempt.id },
      deps(proposedSend),
    );
    expect(proposedCalls).toHaveLength(1);
    expect(proposedCalls[0]?.icalEvent).toBeUndefined();
    expect(mailJsonLd(proposedCalls[0]?.html)).toBeNull();
  });

  it("AC7: a :confirmed delivery whose slot has since been cancelled sends plain — no attachment, no error, no retry", async () => {
    const { person } = await seedCandidate("en");
    const { slot } = await seedCandidacyConfirmedSlot(person.id);
    const attempt = await seedScheduleAttempt(person.subjectToken, slot.id, "confirmed");
    await t.db
      .update(interviewSlots)
      .set({ status: "cancelled", updatedAt: new Date() })
      .where(eq(interviewSlots.id, slot.id));
    const { send, calls } = fakeSend();
    await deliverEmail(t.db, { organizationId, emailDeliveryId: attempt.id }, deps(send));
    expect(calls).toHaveLength(1);
    expect(calls[0]?.icalEvent).toBeUndefined();
    expect(mailJsonLd(calls[0]?.html)).toBeNull();
    expect(calls[0]?.text).toBe(
      notificationMailFor("interview_schedule_updated", { locale: "en" }).text,
    );
    const [row] = await t.db.select().from(emailDeliveries);
    expect(row?.deliveredAt).not.toBeNull();
    expect(row?.lastError).toBeNull();
  });

  it("a :confirmed delivery addressed to someone other than the slot's candidate sends plain — the ICS read is the recipient's own self-read, never the slot id's", async () => {
    const { person } = await seedCandidate("en");
    const { slot } = await seedCandidacyConfirmedSlot(person.id);
    // Another verified candidate holds the recipient token: the slot is
    // real and confirmed, but not theirs — the facts fold to null and the
    // plain mail goes out with no attachment, no JSON-LD, no error.
    const { person: bystander } = await seedCandidate("en");
    const attempt = await seedScheduleAttempt(bystander.subjectToken, slot.id, "confirmed");
    const { send, calls } = fakeSend();
    await deliverEmail(t.db, { organizationId, emailDeliveryId: attempt.id }, deps(send));
    expect(calls).toHaveLength(1);
    expect(calls[0]?.icalEvent).toBeUndefined();
    expect(mailJsonLd(calls[0]?.html)).toBeNull();
    expect(calls[0]?.text).toBe(
      notificationMailFor("interview_schedule_updated", { locale: "en" }).text,
    );
    const [row] = await t.db.select().from(emailDeliveries);
    expect(row?.deliveredAt).not.toBeNull();
    expect(row?.lastError).toBeNull();
  });
});

describe("deliver-email worker — arm-split stage mail + direct landings (ADR-0147)", () => {
  const webDeps = (send: SendNotificationMail) => ({
    ...deps(send),
    env: { ...SMTP_ENV, MW_PUBLIC_WEB_URL: "https://app.example.com" },
  });

  async function seedPublishedJob(): Promise<string> {
    return first(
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
  }

  /** Walk a real candidacy through the choke to `to`; return its stage email attempt. */
  async function seedStageAttempt(personId: string, to: "offered" | "declined") {
    await setDisclosurePolicy(t.db, {
      personId,
      actorPersonId: personId,
      subject: "identity",
      policy: "private",
    });
    const jobId = await seedPublishedJob();
    const channels = [createEmailChannel(() => t.db, SMTP_ENV)];
    const { candidacy } = await openCandidacyForTest(t.db, { personId, jobId });
    if (to === "offered") {
      // The announcement arms on the way publish no email legs (ADR-0147).
      for (const step of ["screening_passed", "interviewing"] as const) {
        await transitionCandidacy(
          t.db,
          staffRecordViewer({ organizationId }),
          { candidacyId: candidacy.id, to: step },
          channels,
        );
      }
      expect(await t.db.select().from(emailDeliveries)).toHaveLength(0);
    }
    await transitionCandidacy(
      t.db,
      staffRecordViewer({ organizationId }),
      { candidacyId: candidacy.id, to },
      channels,
    );
    const attempts = await t.db
      .select({ id: emailDeliveries.id, kind: notificationDeliveries.kind })
      .from(emailDeliveries)
      .innerJoin(
        notificationDeliveries,
        eq(notificationDeliveries.id, emailDeliveries.notificationDeliveryId),
      );
    const attempt = first(attempts.filter((row) => row.kind === "candidacy_stage_changed"));
    const requests = attempts.filter((row) => row.kind === "material_request_received");
    expect(attempts).toHaveLength(to === "offered" ? 2 : 1);
    return { jobId, attempt, request: () => first(requests) };
  }

  it("offered re-reads the transition arm: offer copy + the engagement-room landing — from a job that carries another organization's id", async () => {
    const { person } = await seedCandidate("ja");
    const { jobId, attempt, request } = await seedStageAttempt(person.id, "offered");
    const { send, calls } = fakeSend();
    await deliverEmail(
      t.db,
      { organizationId: olderOrganizationId, emailDeliveryId: attempt.id },
      webDeps(send),
    );
    expect(calls).toHaveLength(1);
    expect(calls[0]?.subject).toBe(candidacyStageChangedMail("offered", { locale: "ja" }).subject);
    expect(calls[0]?.text).toContain(`https://app.example.com/engagements/${jobId}`);
    expect(calls[0]?.text).not.toContain("選考が進みました");

    await deliverEmail(t.db, { organizationId, emailDeliveryId: request().id }, webDeps(send));
    expect(calls).toHaveLength(2);
    expect(calls[1]?.subject).toBe(
      notificationMailFor("material_request_received", { locale: "ja" }).subject,
    );
    expect(calls[1]?.text).toContain("https://app.example.com/decisions?tab=material");
  });

  it.each(["muted", "login removed"])(
    "skips a sharing request retry after a change to the candidate account (%s)",
    async (reason) => {
      const { person } = await seedDualRoleRecipient();
      const { request } = await seedStageAttempt(person.id, "offered");
      const task = { organizationId, emailDeliveryId: request().id };
      const { send, calls } = fakeSend(new Error("temporary outage"));
      await expect(deliverEmail(t.db, task, deps(send))).rejects.toThrow(/transient/);
      expect(calls).toHaveLength(1);
      if (reason === "muted") {
        await setNotificationPreference(t.db, {
          personId: person.id,
          kind: "material_request_received",
          channel: "email",
          enabled: false,
        });
      } else {
        await t.db.delete(candidateAuthUsers).where(eq(candidateAuthUsers.personId, person.id));
      }
      await deliverEmail(t.db, task, deps(send, 2));
      expect(calls).toHaveLength(1);
      const row = first(
        await t.db
          .select()
          .from(emailDeliveries)
          .where(eq(emailDeliveries.id, task.emailDeliveryId)),
      );
      expect(row.deliveredAt).toBeNull();
      expect(row.lastError).toBe(
        reason === "muted"
          ? "material_request_received is off for email at send time"
          : "recipient no longer resolves to a verified sign-in address for this kind",
      );
    },
  );

  it("declined speaks the outcome: decline copy + the engagement-room landing", async () => {
    const { person } = await seedCandidate("en");
    const { jobId, attempt } = await seedStageAttempt(person.id, "declined");
    const { send, calls } = fakeSend();
    await deliverEmail(t.db, { organizationId, emailDeliveryId: attempt.id }, webDeps(send));
    expect(calls).toHaveLength(1);
    expect(calls[0]?.subject).toBe(candidacyStageChangedMail("declined", { locale: "en" }).subject);
    expect(calls[0]?.subject).not.toContain("forward");
    expect(calls[0]?.text).toContain(`https://app.example.com/engagements/${jobId}`);
  });

  it("a stage delivery whose transition no longer resolves is a fail-closed permanent skip", async () => {
    const { person } = await seedCandidate("en");
    // Drift shape: a stage delivery whose dedupe key names no readable
    // transition (delivery rows are append-only — seed the bad key directly).
    await publishNotification(
      t.db,
      {
        schemaVersion: NOTIFICATION_EVENT_VERSION,
        addressedTo: "candidate",
        kind: "candidacy_stage_changed",
        organizationId: organizationId,
        recipientToken: person.subjectToken,
        subject: { kind: "candidacy", ref: crypto.randomUUID() },
        dedupeKey: crypto.randomUUID(),
        occurredAt: new Date(),
      },
      [createEmailChannel(() => t.db, SMTP_ENV)],
    );
    const attempt = first(await t.db.select().from(emailDeliveries));
    const { send, calls } = fakeSend();
    await deliverEmail(t.db, { organizationId, emailDeliveryId: attempt.id }, webDeps(send));
    expect(calls).toHaveLength(0);
    const [row] = await t.db.select().from(emailDeliveries);
    expect(row?.deliveredAt).toBeNull();
    expect(row?.lastError).toContain("not an external arm");
  });

  /** One in_app message delivery on a given thread ref; returns its row id. */
  async function seedThreadMessage(recipientToken: string, threadRef: string): Promise<string> {
    const dedupeKey = `msg:${crypto.randomUUID()}`;
    await publishNotification(
      t.db,
      {
        schemaVersion: NOTIFICATION_EVENT_VERSION,
        addressedTo: "candidate",
        kind: "message_received",
        organizationId: organizationId,
        recipientToken,
        subject: { kind: "thread", ref: threadRef },
        dedupeKey,
        occurredAt: new Date(),
      },
      [inAppChannel],
    );
    return first(
      await t.db
        .select({ id: notificationDeliveries.id })
        .from(notificationDeliveries)
        .where(eq(notificationDeliveries.dedupeKey, dedupeKey)),
    ).id;
  }

  /** The digest scan's enqueue step, anchored on one delivery row (the choke core). */
  async function seedDigestAttempt(anchorId: string) {
    await enqueueEmailDeliveryForNotification(t.db, { organizationId }, anchorId);
    const rows = await t.db
      .select()
      .from(emailDeliveries)
      .where(eq(emailDeliveries.notificationDeliveryId, anchorId));
    return first(rows);
  }

  it("a digest whose window holds ONE distinct thread lands on that thread's room; several land on the queue", async () => {
    const { person } = await seedCandidate("en");
    const thread = crypto.randomUUID();
    const anchorId = await seedThreadMessage(person.subjectToken, thread);
    const attempt = await seedDigestAttempt(anchorId);
    const { send, calls } = fakeSend();
    await deliverEmail(t.db, { organizationId, emailDeliveryId: attempt.id }, webDeps(send));
    expect(calls).toHaveLength(1);
    expect(calls[0]?.text).toContain(`https://app.example.com/conversations/${thread}`);

    // A second distinct thread in the window: back to the queue landing.
    const { person: other } = await seedCandidate("en");
    await seedThreadMessage(other.subjectToken, crypto.randomUUID());
    const secondAnchor = await seedThreadMessage(other.subjectToken, crypto.randomUUID());
    const secondAttempt = await seedDigestAttempt(secondAnchor);
    const { send: send2, calls: calls2 } = fakeSend();
    await deliverEmail(t.db, { organizationId, emailDeliveryId: secondAttempt.id }, webDeps(send2));
    expect(calls2).toHaveLength(1);
    expect(calls2[0]?.text).toContain("https://app.example.com/decisions");
    expect(calls2[0]?.text).not.toContain("/conversations/");
  });

  it("a digest is not sent once the person has turned message mails off after it was queued", async () => {
    const { person } = await seedCandidate("en");
    const attempt = await seedDigestAttempt(
      await seedThreadMessage(person.subjectToken, crypto.randomUUID()),
    );
    await setNotificationPreference(t.db, {
      personId: person.id,
      kind: "message_received",
      channel: "email",
      enabled: false,
    });
    const { send, calls } = fakeSend();
    await deliverEmail(t.db, { organizationId, emailDeliveryId: attempt.id }, webDeps(send));
    expect(calls).toHaveLength(0);
    const [row] = await t.db.select().from(emailDeliveries);
    expect(row?.deliveredAt).toBeNull();
    expect(row?.lastError).toBe("message_received is off for email at send time");
  });
});

describe("deliver-email worker — staff recipients", () => {
  const WEB_ENV = { ...SMTP_ENV, MW_PUBLIC_WEB_URL: "https://app.example.com" };
  const webDeps = (send: SendNotificationMail) => ({ ...deps(send), env: WEB_ENV });

  /** Publish one staff-kind event through the email channel; return its attempt row. */
  async function seedStaffAttempt(
    recipientToken: string,
    kind:
      | "candidacy_advance_pending"
      | "interview_slot_responded"
      | "interview_slot_confirmation_nudge"
      | "interview_cancelled",
    subject: { kind: "candidacy"; ref: string },
    dedupeKey?: string,
  ) {
    await publishNotification(
      t.db,
      {
        schemaVersion: NOTIFICATION_EVENT_VERSION,
        addressedTo: "staff",
        kind,
        organizationId: organizationId,
        recipientToken,
        subject,
        ...(dedupeKey !== undefined && { dedupeKey }),
        occurredAt: new Date(),
      },
      [createEmailChannel(() => t.db, SMTP_ENV)],
    );
    return first(await t.db.select().from(emailDeliveries));
  }

  it("sends the staff-voice mail to the verified STAFF address with the staff landing and the preference line", async () => {
    const { person, email } = await seedStaff("ja");
    const candidacyRef = crypto.randomUUID();
    const attempt = await seedStaffAttempt(person.subjectToken, "candidacy_advance_pending", {
      kind: "candidacy",
      ref: candidacyRef,
    });
    const { send, calls } = fakeSend();
    await deliverEmail(t.db, { organizationId, emailDeliveryId: attempt.id }, webDeps(send));
    expect(calls).toHaveLength(1);
    expect(calls[0]?.to).toBe(email);
    expect(calls[0]?.subject).toBe(
      staffNotificationMailFor("candidacy_advance_pending", { locale: "ja" }).subject,
    );
    // Direct staff landing: the subject ref IS the advance decision's card.
    expect(calls[0]?.text).toContain(
      `https://app.example.com/org/decisions/advance/${candidacyRef}`,
    );
    // The preference line closes the body (ADR-0164) — staff mail included.
    expect(calls[0]?.text).toContain("通知の受け取り方は、アプリの設定（通知）から変更できます。");
    const [row] = await t.db.select().from(emailDeliveries);
    expect(row?.deliveredAt).not.toBeNull();
  });

  it("the advance-pending mail on an agreed-terms seat lands on the agreement's chat — the seat's stance home (D-069)", async () => {
    const { person } = await seedStaff("ja");
    // The agreed-terms seat (ADR-0229): the chat, the record answered proceed,
    // the requisition that names the agreement and no job, its candidacy.
    const candidate = first(
      await t.db.insert(persons).values({ name: "Taro Candidate", resume }).returning(),
    );
    const thread = await openThread(t.db, {
      schemaVersion: OPEN_THREAD_INPUT_VERSION,
      organizationId,
      participants: [
        { personId: candidate.id, role: "candidate" },
        { personId: person.id, role: "employer" },
      ],
    });
    const record = first(
      await t.db
        .insert(agreements)
        .values({
          organizationId,
          personId: candidate.id,
          threadId: thread.id,
          origin: "chat",
          recordedByPersonId: person.id,
          recordedAt: new Date(),
          answer: "proceed",
          answeredAt: new Date(),
        })
        .returning(),
    );
    const seat = first(
      await t.db
        .insert(requisitions)
        .values({ organizationId, agreementId: record.id })
        .returning(),
    );
    const candidacy = first(
      await t.db
        .insert(candidacies)
        .values({
          organizationId,
          requisitionId: seat.id,
          personId: candidate.id,
          state: "applied",
          appliedAt: new Date(),
          stateChangedAt: new Date(),
        })
        .returning(),
    );
    const attempt = await seedStaffAttempt(person.subjectToken, "candidacy_advance_pending", {
      kind: "candidacy",
      ref: candidacy.id,
    });
    const { send, calls } = fakeSend();
    await deliverEmail(
      t.db,
      { organizationId: olderOrganizationId, emailDeliveryId: attempt.id },
      webDeps(send),
    );
    expect(calls).toHaveLength(1);
    expect(calls[0]?.text).toContain(`https://app.example.com/messages/${thread.id}`);
    expect(calls[0]?.text).not.toContain("/decisions/advance/");
  });

  it("a folded kind mails the staff copy and lands on the schedule decision card", async () => {
    const { person } = await seedStaff("en");
    const candidacyRef = crypto.randomUUID();
    const attempt = await seedStaffAttempt(person.subjectToken, "interview_slot_responded", {
      kind: "candidacy",
      ref: candidacyRef,
    });
    const { send, calls } = fakeSend();
    await deliverEmail(t.db, { organizationId, emailDeliveryId: attempt.id }, webDeps(send));
    expect(calls).toHaveLength(1);
    expect(calls[0]?.subject).toBe(
      staffNotificationMailFor("interview_slot_responded", { locale: "en" }).subject,
    );
    expect(calls[0]?.text).toContain(
      `https://app.example.com/org/decisions/schedule/${candidacyRef}`,
    );
  });

  it("the confirmation nudge finally reaches its owner: staff copy with the start-time line, slot re-read at send time", async () => {
    const { person } = await seedStaff("ja");
    await setPersonTimeZone(t.db, { personId: person.id, timeZone: "Asia/Tokyo" });
    const startsAt = futureSlotStart(7);
    const job = first(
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
    );
    // The slot hangs off a candidate's candidacy; the staff seat is the recipient.
    const { person: candidate } = await seedCandidate("ja");
    const applied = await openCandidacyForTest(t.db, { personId: candidate.id, jobId: job.id });
    const slot = first(
      await t.db
        .insert(interviewSlots)
        .values({
          organizationId: organizationId,
          candidacyId: applied.candidacy.id,
          startsAt,
          status: "proposed",
          candidateResponse: "accepted",
          respondedAt: new Date(),
        })
        .returning(),
    );
    const attempt = await seedStaffAttempt(
      person.subjectToken,
      "interview_slot_confirmation_nudge",
      { kind: "candidacy", ref: applied.candidacy.id },
      `interview_slot_confirmation_nudge:${slot.id}:24h`,
    );
    const { send, calls } = fakeSend();
    await deliverEmail(
      t.db,
      { organizationId: olderOrganizationId, emailDeliveryId: attempt.id },
      webDeps(send),
    );
    expect(calls).toHaveLength(1);
    const formatted = formatInterviewStartTime(startsAt, "Asia/Tokyo", "ja");
    expect(calls[0]?.subject).toBe(
      staffInterviewStartMail("interview_slot_confirmation_nudge", formatted, { locale: "ja" })
        .subject,
    );
    expect(calls[0]?.text).toContain(formatted);
    // The staff schedule row lands on the schedule decision card of the candidacy.
    expect(calls[0]?.text).toContain(
      `https://app.example.com/org/decisions/schedule/${applied.candidacy.id}`,
    );
  });

  /** One candidacy of the organization, and a way to hang cancelled interviews off it. */
  async function seedCancelledInterviews() {
    const startsAt = futureSlotStart(7);
    const job = first(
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
    );
    const { person: candidate } = await seedCandidate("ja");
    const applied = await openCandidacyForTest(t.db, { personId: candidate.id, jobId: job.id });
    const cancelledAt = new Date("2026-08-05T00:00:00.000Z");
    const seedSlot = async (cancelledBy: "candidate" | "employer", note: string | null) =>
      first(
        await t.db
          .insert(interviewSlots)
          .values({
            organizationId: organizationId,
            candidacyId: applied.candidacy.id,
            startsAt,
            status: "cancelled",
            confirmedAt: new Date("2026-07-20T09:30:00.000Z"),
            cancelledAt,
            cancelledBy,
            candidateAvailabilityNote: note,
          })
          .returning(),
      );
    return { startsAt, candidacyId: applied.candidacy.id, seedSlot };
  }

  it("the candidate's cancellation mails the staff fact with the start in the recipient's zone and the candidate's words as a quoted line; the company's own cancellation falls to the plain staff copy", async () => {
    const { person } = await seedStaff("ja");
    await setPersonTimeZone(t.db, { personId: person.id, timeZone: "Asia/Tokyo" });
    const { startsAt, candidacyId, seedSlot } = await seedCancelledInterviews();
    const byCandidate = await seedSlot("candidate", "Weekday evenings");
    const attempt = await seedStaffAttempt(
      person.subjectToken,
      "interview_cancelled",
      { kind: "candidacy", ref: candidacyId },
      `${byCandidate.id}:cancelled:staff`,
    );
    const { send, calls } = fakeSend();
    await deliverEmail(
      t.db,
      { organizationId: olderOrganizationId, emailDeliveryId: attempt.id },
      webDeps(send),
    );
    expect(calls).toHaveLength(1);
    const formatted = formatInterviewStartTime(startsAt, "Asia/Tokyo", "ja");
    expect(calls[0]?.subject).toBe("面談が取り消されました");
    expect(calls[0]?.text).toContain(formatted);
    expect(calls[0]?.text).toContain(
      "が取り消しました。新しい候補日を出すか、見送るかを、決めることに置きました。",
    );
    expect(calls[0]?.text).toContain("さんの都合のいい時間帯: 「Weekday evenings」");
    expect(calls[0]?.text).toContain(
      `https://app.example.com/org/decisions/schedule/${candidacyId}`,
    );
    // The company's calendar is not the candidate's invitation: nothing attaches.
    expect(calls[0]?.icalEvent).toBeUndefined();

    // The company's own cancellation is not the staff fact at all and falls
    // to the plain staff copy.
    const byEmployer = await seedSlot("employer", "Weekday evenings");
    await seedStaffAttempt(
      person.subjectToken,
      "interview_cancelled",
      { kind: "candidacy", ref: candidacyId },
      `${byEmployer.id}:cancelled:staff`,
    );
    // The helper hands back the FIRST row; this is the second attempt.
    const plainAttempt = (await t.db.select().from(emailDeliveries)).at(-1);
    if (plainAttempt === undefined) throw new Error("no email delivery row");
    await deliverEmail(t.db, { organizationId, emailDeliveryId: plainAttempt.id }, webDeps(send));
    expect(calls).toHaveLength(2);
    expect(calls[1]?.subject).toBe(
      staffNotificationMailFor("interview_cancelled", { locale: "ja" }).subject,
    );
    expect(calls[1]?.text).not.toContain("Weekday evenings");
    expect(calls[1]?.text).not.toContain(formatted);
  });

  /** A second, older seat of the person at the other organization, with its own sign-in. */
  async function seedOlderSeat(personId: string) {
    await t.db.insert(orgMemberships).values(
      [organizationId, olderOrganizationId].map((seat) => ({
        organizationId: seat,
        personId,
        role: "admin" as const,
      })),
    );
    await t.db.insert(staffAuthUsers).values({
      name: "Hana Recruiter",
      email: `older-${crypto.randomUUID()}@example.com`,
      emailVerified: true,
      personId,
      organizationId: olderOrganizationId,
      createdAt: new Date("2020-01-01T00:00:00Z"),
    });
  }

  it("a staff member with an older seat at another organization gets the candidate's cancellation at the address of the interview's organization, which the mail names", async () => {
    const { person, email } = await seedStaff("ja");
    await seedOlderSeat(person.id);
    const { startsAt, candidacyId, seedSlot } = await seedCancelledInterviews();
    const slot = await seedSlot("candidate", "Weekday evenings");
    const attempt = await seedStaffAttempt(
      person.subjectToken,
      "interview_cancelled",
      { kind: "candidacy", ref: candidacyId },
      `${slot.id}:cancelled:staff`,
    );
    const { send, calls } = fakeSend();
    await deliverEmail(t.db, { organizationId, emailDeliveryId: attempt.id }, webDeps(send));
    expect(calls).toHaveLength(1);
    expect(calls[0]?.to).toBe(email);
    expect(calls[0]?.subject).toBe("面談が取り消されました");
    const paragraphs = calls[0]?.text.split("\n\n") ?? [];
    expect(paragraphs[0]).toBe("会社: mail worker organization");
    expect(paragraphs[1]).toContain(formatInterviewStartTime(startsAt, null, "ja"));
    expect(paragraphs[2]).toContain("「Weekday evenings」");
    expect(paragraphs.slice(3, 5)).toEqual([
      "リンクは、このメールが届いたアドレスでログインしてから開いてください。",
      `https://app.example.com/org/decisions/schedule/${candidacyId}`,
    ]);
  });

  it("a notice queued before the seat ended goes nowhere, although the person still signs in at another organization", async () => {
    const { person } = await seedStaff("en");
    await seedOlderSeat(person.id);
    const attempt = await seedStaffAttempt(person.subjectToken, "candidacy_advance_pending", {
      kind: "candidacy",
      ref: crypto.randomUUID(),
    });
    await t.db.delete(staffAuthUsers).where(eq(staffAuthUsers.organizationId, organizationId));
    const { send, calls } = fakeSend();
    await deliverEmail(t.db, { organizationId, emailDeliveryId: attempt.id }, deps(send));
    expect(calls).toHaveLength(0);
    const [row] = await t.db.select().from(emailDeliveries);
    expect(row?.lastError).toContain("no longer resolves");
  });

  it("a staff cancellation never goes to the candidate address after the staff sign-in ends", async () => {
    const { person } = await seedDualRoleRecipient();
    const attempt = await seedStaffAttempt(person.subjectToken, "interview_cancelled", {
      kind: "candidacy",
      ref: crypto.randomUUID(),
    });
    await t.db.delete(staffAuthUsers).where(eq(staffAuthUsers.personId, person.id));
    const { send, calls } = fakeSend();
    await deliverEmail(t.db, { organizationId, emailDeliveryId: attempt.id }, deps(send));
    expect(calls).toHaveLength(0);
    const [row] = await t.db.select().from(emailDeliveries);
    expect(row?.lastError).toContain("no longer resolves");
  });

  it("the side of the notice picks the account: staff words to the staff address of a person who is a candidate too, and a candidate notice never to a staff address", async () => {
    const { person, email, candidateEmail } = await seedDualRoleRecipient();
    const ref = crypto.randomUUID();
    const toStaff = await seedStaffAttempt(person.subjectToken, "interview_cancelled", {
      kind: "candidacy",
      ref,
    });
    const { send, calls } = fakeSend();
    await deliverEmail(t.db, { organizationId, emailDeliveryId: toStaff.id }, webDeps(send));
    expect(calls).toHaveLength(1);
    expect(calls[0]?.to).toBe(email);
    expect(calls[0]?.text).toBe(
      staffNotificationMailFor("interview_cancelled", {
        locale: "en",
        webUrl: "https://app.example.com",
        landingPath: `/org/decisions/schedule/${ref}`,
      }).text,
    );

    // A mail to a candidate never names the company, whatever seats the person holds.
    await seedOlderSeat(person.id);
    await t.db.delete(emailDeliveries);
    const toCandidate = await seedAttempt(person.subjectToken);
    await deliverEmail(t.db, { organizationId, emailDeliveryId: toCandidate.id }, deps(send));
    expect(calls.slice(1).map(({ to, text }) => ({ to, text }))).toEqual([
      {
        to: candidateEmail,
        text: notificationMailFor("interview_completed", { locale: "en" }).text,
      },
    ]);

    await t.db.delete(emailDeliveries);
    const afterClosing = await seedAttempt(person.subjectToken);
    await t.db.delete(candidateAuthUsers).where(eq(candidateAuthUsers.personId, person.id));
    await deliverEmail(t.db, { organizationId, emailDeliveryId: afterClosing.id }, deps(send));
    expect(calls).toHaveLength(2);
  });

  it("a digest to staff counts and opens the messages to staff of its own organization", async () => {
    const { person, email } = await seedStaff("en");
    await seedOlderSeat(person.id);
    const thread = crypto.randomUUID();
    for (const [addressedTo, sender, ref] of [
      ["staff", olderOrganizationId, crypto.randomUUID()],
      ["candidate", organizationId, crypto.randomUUID()],
      ["staff", organizationId, thread],
    ] as const) {
      await publishNotification(
        t.db,
        {
          schemaVersion: NOTIFICATION_EVENT_VERSION,
          addressedTo,
          kind: "message_received",
          organizationId: sender,
          recipientToken: person.subjectToken,
          subject: { kind: "thread", ref },
          occurredAt: new Date(),
        },
        [inAppChannel],
      );
    }
    const anchor = first(
      await t.db
        .select({ id: notificationDeliveries.id })
        .from(notificationDeliveries)
        .where(eq(notificationDeliveries.subjectRef, thread)),
    );
    await enqueueEmailDeliveryForNotification(t.db, { organizationId }, anchor.id);
    const attempt = first(await t.db.select().from(emailDeliveries));
    const { send, calls } = fakeSend();
    await deliverEmail(t.db, { organizationId, emailDeliveryId: attempt.id }, webDeps(send));
    expect(calls[0]?.to).toBe(email);
    expect(calls[0]?.text).toContain(
      "Company: mail worker organization\n\nYou have 1 new message.",
    );
    expect(calls[0]?.text).toContain(`https://app.example.com/messages/${thread}`);

    // A row older than the record of the side is a digest of its own.
    const unstated = first(
      await t.db
        .insert(notificationDeliveries)
        .values({
          provenance: "observed",
          organizationId,
          recipientToken: person.subjectToken,
          kind: "message_received",
          channel: "in_app",
          subjectKind: "thread",
          subjectRef: crypto.randomUUID(),
          occurredAt: new Date(),
        })
        .returning(),
    );
    await enqueueEmailDeliveryForNotification(t.db, { organizationId }, unstated.id);
    const second = first(
      await t.db
        .select()
        .from(emailDeliveries)
        .where(eq(emailDeliveries.notificationDeliveryId, unstated.id)),
    );
    await deliverEmail(t.db, { organizationId, emailDeliveryId: second.id }, webDeps(send));
    expect(calls[1]?.text).toContain("You have 1 new message.");
  });

  it("a mail that a staff member turned off after it was queued is not sent, and the in-app notification stays", async () => {
    const { person } = await seedStaff("en");
    await publishNotification(
      t.db,
      {
        schemaVersion: NOTIFICATION_EVENT_VERSION,
        addressedTo: "staff",
        kind: "candidacy_advance_pending",
        organizationId,
        recipientToken: person.subjectToken,
        subject: { kind: "candidacy", ref: crypto.randomUUID() },
        occurredAt: new Date(),
      },
      [inAppChannel, createEmailChannel(() => t.db, SMTP_ENV)],
    );
    const attempt = first(await t.db.select().from(emailDeliveries));
    const inAppRows = () =>
      t.db
        .select()
        .from(notificationDeliveries)
        .where(eq(notificationDeliveries.channel, "in_app"));
    const queued = await inAppRows();
    expect(queued).toHaveLength(1);
    await setNotificationPreference(t.db, {
      personId: person.id,
      kind: "candidacy_advance_pending",
      channel: "email",
      enabled: false,
    });
    const { send, calls } = fakeSend();
    await deliverEmail(t.db, { organizationId, emailDeliveryId: attempt.id }, deps(send));
    expect(calls).toHaveLength(0);
    const [row] = await t.db.select().from(emailDeliveries);
    expect(row?.deliveredAt).toBeNull();
    expect(row?.lastError).toBe("candidacy_advance_pending is off for email at send time");
    expect(await inAppRows()).toEqual(queued);
  });

  it("an unverified staff seat is a fail-closed permanent skip at send time", async () => {
    const { person } = await seedStaff("en");
    const attempt = await seedStaffAttempt(person.subjectToken, "candidacy_advance_pending", {
      kind: "candidacy",
      ref: crypto.randomUUID(),
    });
    await t.db
      .update(staffAuthUsers)
      .set({ emailVerified: false })
      .where(eq(staffAuthUsers.personId, person.id));
    const { send, calls } = fakeSend();
    await deliverEmail(t.db, { organizationId, emailDeliveryId: attempt.id }, deps(send));
    expect(calls).toHaveLength(0);
    const [row] = await t.db.select().from(emailDeliveries);
    expect(row?.deliveredAt).toBeNull();
    expect(row?.lastError).toContain("no longer resolves");
  });
});

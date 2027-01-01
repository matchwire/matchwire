import { randomUUID } from "node:crypto";
import {
  closeDb,
  conversationReplyDrafts,
  getDb,
  grantReplyAssistConsent,
  hasReplyAssistConsent,
  jobs,
  llmSpendByLaneForDay,
  messages,
  notificationDeliveries,
  openThread,
  organizations,
  orgMemberships,
  persons,
  postMessage,
  replyAssistConsents,
  setConversationReplyDraft,
  threads,
  withdrawReplyAssistConsent,
} from "@matchwire/db";
import { createTestDb, first, type TestDb, truncateAll } from "@matchwire/db/testing";
import {
  OPEN_THREAD_INPUT_VERSION,
  POST_MESSAGE_INPUT_VERSION,
  REPLY_ASSIST_NOTICE_VERSION,
  CANDIDATE_PROFILE_VERSION,
  JOB_POSTING_VERSION,
} from "@matchwire/schema";
import { asc, eq } from "drizzle-orm";
import { RouterContextProvider } from "react-router";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { signUpCandidate } from "../auth/candidate-actions.server";
import { i18nextMiddleware } from "../i18n/i18next.server";
import { checkRewriteRateLimit, draftChatReplyText, rewriteText } from "../rewrite.server";
import { action as conversationAction, loader as conversationLoader } from "./conversation";

// The three key-dependent seams the reply box's tools reach: the Redis-backed
// rate limiter, the polish LLM and the reply generator. Everything else —
// the gate, the material window, the one draft writer, the message seam — is real.
vi.mock("../rewrite.server", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../rewrite.server")>();
  return {
    ...actual,
    checkRewriteRateLimit: vi.fn(),
    rewriteText: vi.fn(),
    draftChatReplyText: vi.fn(),
  };
});
const rateLimitMock = vi.mocked(checkRewriteRateLimit);
const rewriteTextMock = vi.mocked(rewriteText);
const generateMock = vi.mocked(draftChatReplyText);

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
  rateLimitMock.mockReset();
  rateLimitMock.mockResolvedValue(true);
  rewriteTextMock.mockReset();
  generateMock.mockReset();
  organizationId = first(
    await t.db.insert(organizations).values({ name: "Example Corp" }).returning(),
  ).id;
});

function cookieOf(headers: Headers): string {
  return headers
    .getSetCookie()
    .map((line) => line.split(";")[0])
    .join("; ");
}

async function candidateSession(): Promise<{ cookie: string; personId: string }> {
  const email = `cand-${randomUUID()}@example.com`;
  const result = await signUpCandidate(new Request("http://localhost/signin"), {
    email,
    password: "correct horse battery",
  });
  if (!result.ok) throw new Error("candidate sign-up failed");
  const [person] = await t.db
    .select({ id: persons.id })
    .from(persons)
    .where(eq(persons.email, email));
  if (person === undefined) throw new Error("person missing after sign-up");
  return { cookie: cookieOf(result.headers), personId: person.id };
}

/** A candidate whose consent to reply assistance stands. */
async function consentingSession(): Promise<{ cookie: string; personId: string }> {
  const session = await candidateSession();
  await grantReplyAssistConsent(t.db, {
    personId: session.personId,
    noticeVersion: REPLY_ASSIST_NOTICE_VERSION,
  });
  return session;
}

async function say(
  threadId: string,
  side: "candidate" | "employer",
  senderPersonId: string,
  body: string,
): Promise<string> {
  await new Promise((resolve) => setTimeout(resolve, 5));
  const posted = await postMessage(
    t.db,
    { schemaVersion: POST_MESSAGE_INPUT_VERSION, threadId, senderPersonId, body },
    side,
  );
  return posted.message.id;
}

/** A chat with one unanswered company message. */
async function seedChat(
  candidateId: string,
): Promise<{ threadId: string; employerId: string; messageId: string }> {
  const employer = first(
    await t.db
      .insert(persons)
      .values({
        name: "Hiring Member",
        resume: {
          schemaVersion: CANDIDATE_PROFILE_VERSION,
          basics: { name: "Hiring Member" },
          // biome-ignore lint/suspicious/noExplicitAny: test fixture resume.
        } as any,
      })
      .returning(),
  );
  // The seated staff member holds the company's voice as an admin.
  await t.db
    .insert(orgMemberships)
    .values({ organizationId, personId: employer.id, role: "admin" });
  const job = first(
    await t.db
      .insert(jobs)
      .values({
        organizationId,
        title: "SRE",
        posting: {
          schemaVersion: JOB_POSTING_VERSION,
          title: "SRE",
          description: "Operating payment infrastructure.",
          hiringOrganization: { name: "Example Corp" },
        },
        publishedAt: new Date(),
      })
      .returning(),
  );
  const thread = await openThread(t.db, {
    schemaVersion: OPEN_THREAD_INPUT_VERSION,
    organizationId,
    subject: { kind: "job", ref: job.id },
    participants: [
      { personId: candidateId, role: "candidate" },
      { personId: employer.id, role: "employer" },
    ],
  });
  const messageId = await say(thread.id, "employer", employer.id, "Do you use English at work?");
  return { threadId: thread.id, employerId: employer.id, messageId };
}

const standingDraft = async (threadId: string, personId: string, messageId: string, body: string) =>
  await setConversationReplyDraft(t.db, {
    threadId,
    personId,
    messageId,
    body,
    generatedAt: new Date("2026-01-01T00:00:00Z"),
  });

async function runWithI18n<T>(
  handler: (args: never) => Promise<T> | T,
  request: Request,
  threadId: string,
): Promise<T> {
  const context = new RouterContextProvider();
  const params = { conversationId: threadId };
  let result: T | undefined;
  let thrown: unknown;
  await i18nextMiddleware({ request, context, params } as never, async () => {
    try {
      result = await handler({ request, context, params } as never);
    } catch (error) {
      thrown = error;
    }
    return new Response(null);
  });
  if (thrown !== undefined) throw thrown;
  return result as T;
}

const load = async (cookie: string, threadId: string) =>
  await runWithI18n(
    conversationLoader,
    new Request(`http://localhost/conversations/${threadId}`, {
      headers: { cookie, "accept-language": "en" },
    }),
    threadId,
  );

async function post(
  cookie: string | null,
  threadId: string,
  fields: Record<string, string>,
): Promise<unknown> {
  const form = new FormData();
  for (const [key, value] of Object.entries(fields)) form.set(key, value);
  return await runWithI18n(
    conversationAction,
    new Request(`http://localhost/conversations/${threadId}`, {
      method: "POST",
      body: form,
      headers: { ...(cookie !== null && { cookie }), "accept-language": "en" },
    }),
    threadId,
  );
}

const statusOf = (result: unknown): number | undefined =>
  (result as { init?: { status?: number } }).init?.status;
const draftRows = async () => await getDb().select().from(conversationReplyDrafts);
const threadMessages = async (threadId: string) =>
  await getDb()
    .select()
    .from(messages)
    .where(eq(messages.threadId, threadId))
    .orderBy(asc(messages.createdAt), asc(messages.id));

describe("reply composer loader data (AC9)", () => {
  it("returns the current draft or null and indicates whether a message needs a reply", async () => {
    const { cookie, personId } = await candidateSession();
    const { threadId, messageId } = await seedChat(personId);
    expect(await load(cookie, threadId)).toMatchObject({
      replyDraft: null,
      awaitsReply: true,
      // Nobody consents by signing up (ADR-0281).
      replyAssist: false,
    });
    await grantReplyAssistConsent(t.db, {
      personId,
      noticeVersion: REPLY_ASSIST_NOTICE_VERSION,
    });
    expect(await load(cookie, threadId)).toMatchObject({ replyAssist: true });

    await standingDraft(threadId, personId, messageId, "I use it at a business level.");
    expect(await load(cookie, threadId)).toMatchObject({
      replyDraft: "I use it at a business level.",
      awaitsReply: true,
    });
    // Reading generated nothing (D-052).
    expect(generateMock).not.toHaveBeenCalled();
  });

  it("drops stale drafts after another company message and disables drafting after a personal reply", async () => {
    const { cookie, personId } = await candidateSession();
    const { threadId, employerId, messageId } = await seedChat(personId);
    await standingDraft(threadId, personId, messageId, "Draft for the first message");
    await say(threadId, "employer", employerId, "One more question.");
    expect(await load(cookie, threadId)).toMatchObject({ replyDraft: null, awaitsReply: true });

    await say(threadId, "candidate", personId, "Understood.");
    expect(await load(cookie, threadId)).toMatchObject({ replyDraft: null, awaitsReply: false });
  });
});

describe("sending original and edited reply drafts (AC10, AC15)", () => {
  it("delivers an unchanged draft verbatim as one personal message and clears it with only message_received", async () => {
    const { cookie, personId } = await candidateSession();
    const { threadId, messageId } = await seedChat(personId);
    const draft = "Thank you for reaching out.\nI use English at a business level.";
    await standingDraft(threadId, personId, messageId, draft);
    const box = (await load(cookie, threadId)).replyDraft;
    expect(box).toBe(draft);

    expect(await post(cookie, threadId, { _action: "reply", body: box ?? "" })).toEqual({
      ok: true,
      intent: "reply",
    });
    const sent = await threadMessages(threadId);
    expect(sent).toHaveLength(2);
    expect(sent[1]).toMatchObject({ senderPersonId: personId, origin: "human", body: draft });
    expect(await load(cookie, threadId)).toMatchObject({ replyDraft: null, awaitsReply: false });
    const kinds = (await getDb().select().from(notificationDeliveries)).map((row) => row.kind);
    expect(new Set(kinds)).toEqual(new Set(["message_received"]));
  });

  it("delivers the edited body verbatim", async () => {
    const { cookie, personId } = await candidateSession();
    const { threadId, messageId } = await seedChat(personId);
    await standingDraft(threadId, personId, messageId, "Draft");
    await post(cookie, threadId, { _action: "reply", body: "Manually revised reply" });
    expect((await threadMessages(threadId))[1]?.body).toBe("Manually revised reply");
  });
});

describe("candidate-only rewrite-field action (AC11)", () => {
  it("rewrites conversation.reply without saving", async () => {
    const { cookie, personId } = await candidateSession();
    const { threadId } = await seedChat(personId);
    rewriteTextMock.mockResolvedValue({ kind: "rewritten", text: "Best regards." });

    const result = await post(cookie, threadId, {
      _action: "rewrite-field",
      kind: "beautify",
      field: "conversation.reply",
      text: "Best wishes",
    });
    expect(result).toEqual({ ok: true, text: "Best regards." });
    expect(rewriteTextMock).toHaveBeenCalledTimes(1);
    expect(rewriteTextMock.mock.calls[0]?.[0]).toMatchObject({
      kind: "beautify",
      field: "conversation.reply",
      text: "Best wishes",
      fieldContext: expect.stringContaining("A candidate's reply to a company"),
    });
    expect(rateLimitMock).toHaveBeenCalledWith(`candidate:${personId}`);
    expect(await threadMessages(threadId)).toHaveLength(1);
    expect(await draftRows()).toHaveLength(0);
  });

  it("rejects unknown fields, blank text and rate limits before calling the LLM", async () => {
    const { cookie, personId } = await candidateSession();
    const { threadId } = await seedChat(personId);
    const base = { _action: "rewrite-field", kind: "beautify", text: "Text" };
    expect(statusOf(await post(cookie, threadId, { ...base, field: "conversation.nope" }))).toBe(
      400,
    );
    expect(
      statusOf(await post(cookie, threadId, { ...base, field: "conversation.reply", text: " " })),
    ).toBe(400);
    rateLimitMock.mockResolvedValue(false);
    expect(statusOf(await post(cookie, threadId, { ...base, field: "conversation.reply" }))).toBe(
      429,
    );
    expect(rewriteTextMock).not.toHaveBeenCalled();
  });

  it("requires a candidate session before calling the LLM", async () => {
    const { personId } = await candidateSession();
    const { threadId } = await seedChat(personId);
    await expect(
      post(null, threadId, {
        _action: "rewrite-field",
        kind: "beautify",
        field: "conversation.reply",
        text: "Text",
      }),
    ).rejects.toBeInstanceOf(Response);
    expect(rewriteTextMock).not.toHaveBeenCalled();
  });
});

describe("requesting a draft with _action=redraft (AC12)", () => {
  it("generates from the current window, stores the row and returns its text", async () => {
    const { cookie, personId } = await consentingSession();
    const { threadId, employerId } = await seedChat(personId);
    await say(threadId, "candidate", personId, "Yes, I use it at work.");
    const newest = await say(threadId, "employer", employerId, "How often?");
    generateMock.mockResolvedValue("Several times a week in meetings with overseas clients.");

    const result = await post(cookie, threadId, { _action: "redraft" });
    expect(result).toEqual({
      ok: true,
      draft: "Several times a week in meetings with overseas clients.",
    });
    expect(generateMock).toHaveBeenCalledTimes(1);
    expect(generateMock.mock.calls[0]?.[0]).toMatchObject({
      messages: [
        { speaker: "company", body: "Do you use English at work?" },
        { speaker: "person", body: "Yes, I use it at work." },
        { speaker: "company", body: "How often?" },
      ],
      orgName: "Example Corp",
      topic: { kind: "job", jobTitle: "SRE" },
    });
    expect(await draftRows()).toMatchObject([
      {
        threadId,
        personId,
        messageId: newest,
        body: "Several times a week in meetings with overseas clients.",
      },
    ]);
    expect((await load(cookie, threadId)).replyDraft).toBe(
      "Several times a week in meetings with overseas clients.",
    );
    // Nothing was sent.
    expect(await threadMessages(threadId)).toHaveLength(3);
  });

  it("records one daily draft_request even without output but excludes denied requests", async () => {
    const { cookie, personId } = await consentingSession();
    const { threadId } = await seedChat(personId);
    const actual = await vi.importActual<typeof import("../rewrite.server")>("../rewrite.server");
    const ledger = () => llmSpendByLaneForDay(getDb(), new Date());
    generateMock.mockImplementation((input, deps) =>
      actual.draftChatReplyText(input, { ...deps, generate: async () => "I use it." }),
    );
    expect(await post(cookie, threadId, { _action: "redraft" })).toEqual({
      ok: true,
      draft: "I use it.",
    });
    expect(await ledger()).toEqual([{ lane: "draft_request", count: 1 }]);

    generateMock.mockImplementation((input, deps) =>
      actual.draftChatReplyText(input, { ...deps, generate: async () => "" }),
    );
    expect(await post(cookie, threadId, { _action: "redraft" })).toEqual({ ok: true, draft: null });
    expect(await ledger()).toEqual([{ lane: "draft_request", count: 2 }]);

    rateLimitMock.mockResolvedValue(false);
    expect(statusOf(await post(cookie, threadId, { _action: "redraft" }))).toBe(429);
    expect(await ledger()).toEqual([{ lane: "draft_request", count: 2 }]);
  });

  it("returns draft:null without changing rows on empty output", async () => {
    const { cookie, personId } = await consentingSession();
    const { threadId, messageId } = await seedChat(personId);
    await standingDraft(threadId, personId, messageId, "Earlier draft");
    generateMock.mockResolvedValue(null);
    expect(await post(cookie, threadId, { _action: "redraft" })).toEqual({ ok: true, draft: null });
    expect(await draftRows()).toMatchObject([{ body: "Earlier draft" }]);
  });

  it("rejects own last messages, closed and foreign chats with 400 before writes, generation or rate checks", async () => {
    const { cookie, personId } = await consentingSession();
    const answered = await seedChat(personId);
    await say(answered.threadId, "candidate", personId, "Already replied.");
    const closed = await seedChat(personId);
    await t.db.update(threads).set({ closedAt: new Date() }).where(eq(threads.id, closed.threadId));
    const other = await candidateSession();
    const foreign = await seedChat(other.personId);

    for (const threadId of [answered.threadId, closed.threadId, foreign.threadId]) {
      const result = await post(cookie, threadId, { _action: "redraft" });
      expect(statusOf(result)).toBe(400);
      expect((result as { data?: unknown }).data).toEqual({
        error: "There is no message from them to reply to, so no draft was made.",
      });
    }
    expect(generateMock).not.toHaveBeenCalled();
    expect(rateLimitMock).not.toHaveBeenCalled();
    expect(await draftRows()).toHaveLength(0);
  });
});

describe("a draft request and the consent to reply assistance", () => {
  const NEEDS_CONSENT = {
    error: "Could not make a draft. Reload the page and review the notice.",
  };

  it("refuses with 403 before reading the chat, generating or checking the rate limit when the person never consented", async () => {
    const { cookie, personId } = await candidateSession();
    const { threadId, messageId } = await seedChat(personId);
    await standingDraft(threadId, personId, messageId, "Earlier draft");
    generateMock.mockResolvedValue("A draft that must not be made");

    const result = await post(cookie, threadId, { _action: "redraft" });
    expect(statusOf(result)).toBe(403);
    expect((result as { data?: unknown }).data).toEqual(NEEDS_CONSENT);
    expect(generateMock).not.toHaveBeenCalled();
    expect(rateLimitMock).not.toHaveBeenCalled();
    expect(await hasReplyAssistConsent(t.db, personId)).toBe(false);
    // What the person had stays: the standing draft, and the reply box still sends.
    expect((await load(cookie, threadId)).replyDraft).toBe("Earlier draft");
    expect(await post(cookie, threadId, { _action: "reply", body: "A reply by hand" })).toEqual({
      ok: true,
      intent: "reply",
    });
  });

  it("records the consent and drafts in one request when the request carries the notice in force", async () => {
    const { cookie, personId } = await candidateSession();
    const { threadId } = await seedChat(personId);
    generateMock.mockResolvedValue("I use it at a business level.");

    expect(
      await post(cookie, threadId, { _action: "redraft", consent: REPLY_ASSIST_NOTICE_VERSION }),
    ).toEqual({ ok: true, draft: "I use it at a business level." });
    expect(await hasReplyAssistConsent(t.db, personId)).toBe(true);
    expect(await t.db.select().from(replyAssistConsents)).toMatchObject([
      { personId, noticeVersion: REPLY_ASSIST_NOTICE_VERSION, withdrawnAt: null },
    ]);
    // The next request needs no consent field.
    expect(await post(cookie, threadId, { _action: "redraft" })).toMatchObject({ ok: true });
  });

  it("keeps the consent when the request that carried it can make no draft", async () => {
    const { cookie, personId } = await candidateSession();
    const { threadId } = await seedChat(personId);
    rateLimitMock.mockResolvedValue(false);

    const result = await post(cookie, threadId, {
      _action: "redraft",
      consent: REPLY_ASSIST_NOTICE_VERSION,
    });
    expect(statusOf(result)).toBe(429);
    expect(generateMock).not.toHaveBeenCalled();
    expect(await hasReplyAssistConsent(t.db, personId)).toBe(true);
  });

  it("refuses a request that carries another notice version, recording nothing", async () => {
    const { cookie, personId } = await candidateSession();
    const { threadId } = await seedChat(personId);
    const result = await post(cookie, threadId, { _action: "redraft", consent: "0" });
    expect(statusOf(result)).toBe(403);
    expect((result as { data?: unknown }).data).toEqual(NEEDS_CONSENT);
    expect(generateMock).not.toHaveBeenCalled();
    expect(await t.db.select().from(replyAssistConsents)).toHaveLength(0);
    expect(await hasReplyAssistConsent(t.db, personId)).toBe(false);
  });

  it("refuses again after the person stops reply assistance", async () => {
    const { cookie, personId } = await consentingSession();
    const { threadId } = await seedChat(personId);
    await withdrawReplyAssistConsent(t.db, { personId });
    const result = await post(cookie, threadId, { _action: "redraft" });
    expect(statusOf(result)).toBe(403);
    expect((result as { data?: unknown }).data).toEqual(NEEDS_CONSENT);
    expect(generateMock).not.toHaveBeenCalled();
  });

  it("polishing the person's own text needs no consent", async () => {
    const { cookie, personId } = await candidateSession();
    const { threadId } = await seedChat(personId);
    rewriteTextMock.mockResolvedValue({ kind: "rewritten", text: "Best regards." });
    expect(
      await post(cookie, threadId, {
        _action: "rewrite-field",
        kind: "beautify",
        field: "conversation.reply",
        text: "Best wishes",
      }),
    ).toEqual({ ok: true, text: "Best regards." });
  });
});

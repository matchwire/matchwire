import { randomUUID } from "node:crypto";
import { closeDb, organizations } from "@matchwire/db";
import { createTestDb, type TestDb, truncateAll } from "@matchwire/db/testing";
import { RouterContextProvider } from "react-router";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { i18nextMiddleware } from "../i18n/i18next.server";
import { action } from "./signin";

const transport = vi.hoisted(() => {
  const sendMail = vi.fn(
    async (_mail: { text?: string; subject?: string }): Promise<unknown> => ({
      messageId: "stub",
    }),
  );
  return { sendMail, createTransport: vi.fn(() => ({ sendMail })) };
});
vi.mock("nodemailer", () => ({ createTransport: transport.createTransport }));

let t: TestDb;
let previousUrl: string | undefined;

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
  await t.db.insert(organizations).values({ name: "Receiving Organization" });
  vi.stubEnv("MW_SMTP_URL", "smtp://localhost:2525");
  vi.stubEnv("MW_SMTP_FROM", "matchwire <auth@example.com>");
  vi.stubEnv("BETTER_AUTH_URL", "http://localhost");
  transport.sendMail.mockClear();
});
afterEach(() => {
  vi.unstubAllEnvs();
});

type ActionResult = { init?: { status?: number } | null; data?: Record<string, unknown> };

async function runAction(fields: Record<string, string>): Promise<ActionResult> {
  const form = new FormData();
  for (const [key, value] of Object.entries(fields)) form.set(key, value);
  const request = new Request("http://localhost/signin?intent=register", {
    method: "POST",
    body: form,
    headers: { "accept-language": "en" },
  });
  const context = new RouterContextProvider();
  let result: unknown;
  await i18nextMiddleware({ request, context, params: {} } as never, async () => {
    result = await action({ request, context, params: {} } as unknown as Parameters<
      typeof action
    >[0]);
    return new Response(null);
  });
  return result as ActionResult;
}

/** The link inside the newest captured mail, with its subject. */
function lastMail(): { subject: string; link: string } {
  const calls = transport.sendMail.mock.calls;
  const mail = calls[calls.length - 1]?.[0];
  const link = String(mail?.text ?? "").match(/https?:\/\/\S+/)?.[0];
  if (link === undefined) throw new Error("no link found in the last captured mail");
  return { subject: String(mail?.subject ?? ""), link };
}

const PASSWORD = "long-enough-password-1";

describe("signup guidance emails for existing addresses include returnTo", () => {
  it("uses <origin>/signin?returnTo=… when supplied and <origin>/signin otherwise, omits cross-realm destinations and returns identical browser responses", async () => {
    const email = `existing-${randomUUID()}@example.com`;
    const jobId = randomUUID();
    const first = await runAction({ intent: "signup", email, password: PASSWORD });
    expect(first.data?.verificationSent).toBe(true);
    expect(lastMail().link).toContain("/verify-email");
    const mailsAfterFirst = transport.sendMail.mock.calls.length;

    const carried = await runAction({
      intent: "signup",
      email,
      password: PASSWORD,
      returnTo: `/search/${jobId}`,
    });
    expect(transport.sendMail.mock.calls.length).toBe(mailsAfterFirst + 1);
    const notice = lastMail();
    expect(notice.link).toBe(`http://localhost/signin?returnTo=%2Fsearch%2F${jobId}`);

    const bare = await runAction({ intent: "signup", email, password: PASSWORD });
    expect(lastMail().link).toBe("http://localhost/signin");
    expect(lastMail().subject).toBe(notice.subject);

    const foreign = await runAction({
      intent: "signup",
      email,
      password: PASSWORD,
      returnTo: "/org/jobs",
    });
    expect(lastMail().link).toBe("http://localhost/signin");

    // The enumeration-resistant reply: the same shape and status whether or
    // not a deep link rode the request, and the same as the first sign-up.
    for (const reply of [carried, bare, foreign]) {
      expect(reply.init?.status).toBe(first.init?.status);
      expect(reply.data?.verificationSent).toBe(true);
      expect(reply.data?.sentTo).toBe(email);
      expect(reply.data?.error).toBeUndefined();
    }
  });
});

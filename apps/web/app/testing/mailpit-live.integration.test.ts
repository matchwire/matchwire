import { randomUUID } from "node:crypto";
import { closeDb, getDb, organizations } from "@matchwire/db";
import { createTestDb, type TestDb } from "@matchwire/db/testing";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { renderAuthMail } from "../auth/auth-mail-renderer.server";
import { makeCandidateAuth } from "../auth/candidate.server";
import { sendAuthMail } from "../auth/mailer.server";
import { runMailpitSmoke } from "./mailpit-smoke";

const live = process.env.MW_MAILPIT_LIVE === "1";

describe.runIf(live)("shared Mailpit live smoke", () => {
  let testDb: TestDb;
  let previousDatabaseUrl: string | undefined;

  beforeAll(async () => {
    testDb = await createTestDb();
    previousDatabaseUrl = process.env.DATABASE_URL;
    process.env.DATABASE_URL = testDb.url;
    await closeDb();
    await testDb.db.insert(organizations).values({ name: "Mailpit smoke organization" });
  });

  afterAll(async () => {
    await closeDb();
    if (previousDatabaseUrl === undefined) delete process.env.DATABASE_URL;
    else process.env.DATABASE_URL = previousDatabaseUrl;
    await testDb.drop();
  });

  it("reads the actual candidate verification recipient, subject, and text URL", async () => {
    const uiUrl = process.env.MW_MAILPIT_UI_URL ?? "http://localhost:8025";
    const webOrigin = process.env.MW_MAILPIT_WEB_ORIGIN ?? "http://localhost:5173";
    // Its own names, never the product's pair: this lane's workers start with
    // that pair held unset, and the smoke injects it below.
    const smtpUrl = process.env.MW_MAILPIT_SMTP_URL ?? "smtp://localhost:1025";
    const smtpFrom = process.env.MW_MAILPIT_SMTP_FROM ?? "matchwire <mailpit@example.test>";
    const email = `candidate-verification-${randomUUID()}@example.test`;
    const smtpEnv = { MW_SMTP_URL: smtpUrl, MW_SMTP_FROM: smtpFrom };
    const auth = makeCandidateAuth(getDb(), smtpEnv, (mail) => sendAuthMail(mail, smtpEnv));
    const expectedSubject = renderAuthMail("candidate_email_verification", {
      locale: "en",
      url: `${webOrigin}/placeholder`,
    }).subject;

    const evidence = await runMailpitSmoke({
      email,
      expectedSubject,
      expectedWebOrigin: webOrigin,
      smtpUrl,
      uiUrl,
      signUp: async (recipient) => {
        const response = await auth.handler(
          new Request(`${webOrigin}/api/auth/sign-up/email`, {
            method: "POST",
            headers: {
              "accept-language": "en",
              "content-type": "application/json",
              origin: webOrigin,
            },
            body: JSON.stringify({
              email: recipient,
              password: "mailpit smoke password 925",
              name: "Mailpit Smoke Candidate",
              callbackURL: "/profile",
            }),
          }),
        );
        if (!response.ok) {
          throw new Error(`candidate signup answered HTTP ${response.status}`);
        }
      },
    });

    expect(evidence.recipient).toBe(email);
    expect(evidence.subject).toBe(expectedSubject);
    expect(evidence.text).toContain(evidence.confirmationUrl);
    const confirmation = new URL(evidence.confirmationUrl);
    expect(confirmation.origin).toBe(webOrigin);
    expect(confirmation.pathname).toContain("/verify-email");

    const redactedQuery = [...confirmation.searchParams.keys()]
      .map((key) => `${key}=<redacted>`)
      .join("&");
    console.info(
      `MAILPIT_SMOKE_EVIDENCE ${JSON.stringify({
        recipient: evidence.recipient,
        subject: evidence.subject,
        textBodyConfirmationUrl: `${confirmation.origin}${confirmation.pathname}${redactedQuery === "" ? "" : `?${redactedQuery}`}`,
        messageId: evidence.messageId,
      })}`,
    );
  }, 45_000);
});

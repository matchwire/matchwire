import { describe, expect, it, vi } from "vitest";
import { runMailpitSmoke } from "./mailpit-smoke";

const options = {
  email: "candidate-unique@example.test",
  expectedSubject: "Confirm your email address",
  expectedWebOrigin: "http://localhost:5199",
  smtpUrl: "smtp://localhost:1025",
  uiUrl: "http://localhost:8025",
};

describe("Mailpit smoke orchestration", () => {
  it("polls past unrelated mail, selects the unique recipient, and reads its text URL", async () => {
    const signUp = vi.fn(async (_email: string) => undefined);
    const sleep = vi.fn(async (_ms: number) => undefined);
    let listCallCount = 0;
    const fetcher = vi.fn(async (input: string | URL | Request) => {
      const url = String(input);
      if (url.endsWith("/readyz")) return new Response("OK");
      if (url.endsWith("/api/v1/messages")) {
        listCallCount += 1;
        return Response.json({
          messages:
            listCallCount === 1
              ? [
                  {
                    ID: "other",
                    Subject: "not ours",
                    To: [{ Address: "someone-else@example.test" }],
                  },
                ]
              : [
                  {
                    ID: "message-925",
                    Subject: options.expectedSubject,
                    To: [{ Address: options.email }],
                  },
                ],
        });
      }
      if (url.endsWith("/api/v1/message/message-925")) {
        return Response.json({
          Text: `Open this link:\n${options.expectedWebOrigin}/api/auth/verify-email?token=opaque`,
        });
      }
      return new Response("not found", { status: 404 });
    });

    const evidence = await runMailpitSmoke({
      ...options,
      signUp,
      fetch: fetcher,
      sleep,
      attempts: 2,
      intervalMs: 1,
    });

    expect(signUp).toHaveBeenCalledWith(options.email);
    expect(sleep).toHaveBeenCalledOnce();
    expect(evidence).toMatchObject({
      messageId: "message-925",
      recipient: options.email,
      subject: options.expectedSubject,
      confirmationUrl: `${options.expectedWebOrigin}/api/auth/verify-email?token=opaque`,
    });
  });

  it("reports the exact endpoints and polling stage when the message never arrives", async () => {
    const fetcher = vi.fn(async (input: string | URL | Request) =>
      String(input).endsWith("/readyz") ? new Response("OK") : Response.json({ messages: [] }),
    );

    await expect(
      runMailpitSmoke({
        ...options,
        signUp: async () => undefined,
        fetch: fetcher,
        sleep: async () => undefined,
        attempts: 2,
        intervalMs: 1,
      }),
    ).rejects.toThrow(
      `Mailpit smoke failed at Mailpit message polling; SMTP=${options.smtpUrl}; UI=${options.uiUrl}; recipient=${options.email}`,
    );
  });

  it("keeps the DB-coupled signup seam replaceable and diagnoses its failure", async () => {
    await expect(
      runMailpitSmoke({
        ...options,
        signUp: async () => {
          throw new Error("database fixture refused signup");
        },
        fetch: async () => new Response("OK"),
      }),
    ).rejects.toThrow(/candidate signup.*database fixture refused signup/);
  });
});

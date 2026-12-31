import { inspect } from "node:util";
import { beforeEach, describe, expect, it, vi } from "vitest";

const transport = vi.hoisted(() => {
  const sendMail = vi.fn(async (): Promise<unknown> => undefined);
  return { sendMail, createTransport: vi.fn(() => ({ sendMail })) };
});
vi.mock("nodemailer", () => ({ createTransport: transport.createTransport }));
vi.mock("@sentry/react-router", () => ({
  captureException: vi.fn(),
}));
/** The ledger seam's production default: stubbed to "not suppressed" so the
 * transport-level cases exercise the real send path without a database. The
 * address mask is the package's own: the receipt line is tested against it. */
vi.mock("@matchwire/db", async () => ({
  getDb: vi.fn(() => ({})),
  isEmailSuppressed: vi.fn(async () => false),
  maskEmailAddresses: (await vi.importActual<typeof import("@matchwire/db")>("@matchwire/db"))
    .maskEmailAddresses,
}));

import { captureException } from "@sentry/react-router";
import {
  AuthMailDeliveryError,
  collectAuthMailFailure,
  EmailSuppressedError,
  isAuthMailDeliveryError,
  isEmailSuppressedError,
  isMailerConfigured,
  sendAuthMail,
  SMTP_TIMEOUT_DEFAULTS_MS,
  withSmtpTimeouts,
} from "./mailer.server";

const { sendMail } = transport;
const SMTP_ENV = { MW_SMTP_URL: "smtp://localhost:1025", MW_SMTP_FROM: "auth@example.com" };

const MAIL = { to: "x@example.com", subject: "s", text: "t" };

/** Unique URL per case: the module caches one transporter per URL. */
let caseId = 0;
function envFor() {
  caseId += 1;
  return { MW_SMTP_URL: `smtp://localhost:2525/${caseId}`, MW_SMTP_FROM: "auth@example.com" };
}

const stdout = vi.spyOn(console, "log").mockImplementation(() => undefined);

/** The receipt lines written so far (other `console.log` output is not one). */
function receiptLines(): string[] {
  return stdout.mock.calls
    .map(([first]) => String(first))
    .filter((line) => line.startsWith("auth mail accepted:"));
}

beforeEach(() => {
  vi.clearAllMocks();
});

describe("SMTP-optional auth mailer", () => {
  it("is configured only when BOTH MW_SMTP_URL and MW_SMTP_FROM are set", () => {
    expect(isMailerConfigured({})).toBe(false);
    expect(isMailerConfigured({ MW_SMTP_URL: "smtp://localhost:1025" })).toBe(false);
    expect(isMailerConfigured({ MW_SMTP_FROM: "auth@example.com" })).toBe(false);
    expect(
      isMailerConfigured({ MW_SMTP_URL: "smtp://localhost:1025", MW_SMTP_FROM: "a@example.com" }),
    ).toBe(true);
    expect(isMailerConfigured({ MW_SMTP_URL: "", MW_SMTP_FROM: "" })).toBe(false);
  });

  it("sendAuthMail without configuration is a wiring bug, not a silent no-op", async () => {
    await expect(sendAuthMail(MAIL, {})).rejects.toThrow(/MW_SMTP_URL/);
    expect(captureException).not.toHaveBeenCalled();
  });
});

describe("SMTP timeouts ride the connection URL", () => {
  it("appends the four timeout defaults as query parameters", () => {
    const url = new URL(withSmtpTimeouts("smtp://user:pass@mail.example.com:587"));
    for (const [option, ms] of Object.entries(SMTP_TIMEOUT_DEFAULTS_MS)) {
      expect(url.searchParams.get(option)).toBe(String(ms));
    }
    expect(url.username).toBe("user");
    expect(url.password).toBe("pass");
  });

  it("an operator-supplied parameter of the same name wins", () => {
    const url = new URL(withSmtpTimeouts("smtp://mail.example.com:587/?connectionTimeout=5000"));
    expect(url.searchParams.get("connectionTimeout")).toBe("5000");
    expect(url.searchParams.get("greetingTimeout")).toBe("10000");
    expect(url.searchParams.get("socketTimeout")).toBe("15000");
    expect(url.searchParams.get("dnsTimeout")).toBe("10000");
  });

  it("createTransport receives the timeout-carrying URL, cached per URL", async () => {
    transport.createTransport.mockClear();
    const env = envFor();
    await sendAuthMail(MAIL, env);
    await sendAuthMail(MAIL, env);
    expect(transport.createTransport).toHaveBeenCalledExactlyOnceWith(
      withSmtpTimeouts(env.MW_SMTP_URL),
    );
  });
});

describe("sendAuthMail failure visibility", () => {
  it("captures the ORIGINAL failure to Sentry and throws AuthMailDeliveryError with its reason on cause", async () => {
    const failure = new Error("connection refused");
    sendMail.mockRejectedValueOnce(failure);
    const thrown = await sendAuthMail(MAIL, envFor()).then(
      () => undefined,
      (error: unknown) => error,
    );
    expect(thrown).toBeInstanceOf(AuthMailDeliveryError);
    expect((thrown as AuthMailDeliveryError).cause).toMatchObject({ message: failure.message });
    expect(isAuthMailDeliveryError(thrown)).toBe(true);
    expect(captureException).toHaveBeenCalledExactlyOnceWith(failure, {
      tags: { mail_path: "auth", mail_quota_suspect: false },
    });
    expect(receiptLines()).toEqual([]);
  });

  it("throws an error without the recipient, whose log lines still say why the send failed", async () => {
    const reply = `450 4.2.0 <${MAIL.to}>: Greylisted`;
    const refusal = Object.assign(new Error(reply), {
      name: "SmtpRefusal",
      code: "EENVELOPE",
      responseCode: 450,
      response: reply,
      rejected: [MAIL.to],
      rejectedErrors: [new Error(reply)],
    });
    sendMail.mockRejectedValueOnce(refusal);
    const thrown = await sendAuthMail(MAIL, envFor()).then(
      () => undefined,
      (error: unknown) => error,
    );
    expect(thrown).toBeInstanceOf(AuthMailDeliveryError);
    expect(inspect(thrown, { depth: null, showHidden: true })).not.toContain(MAIL.to);
    const { errorLogLines } =
      await vi.importActual<typeof import("@matchwire/db")>("@matchwire/db");
    const lines = errorLogLines(thrown).join("\n");
    expect(lines).not.toContain(MAIL.to);
    expect(lines).toContain("caused by: SmtpRefusal: 450 4.2.0 <[email]>: Greylisted");
    expect(captureException).toHaveBeenCalledExactlyOnceWith(refusal, {
      tags: { mail_path: "auth", mail_quota_suspect: false, smtp_response_code: 450 },
    });
  });

  it("says why each address of the SMTP host refused the connection", async () => {
    sendMail.mockRejectedValueOnce(
      new AggregateError([
        new Error("connect ECONNREFUSED ::1:2525"),
        new Error("connect ECONNREFUSED 127.0.0.1:2525"),
      ]),
    );
    await expect(sendAuthMail(MAIL, envFor())).rejects.toMatchObject({
      cause: {
        message: "connect ECONNREFUSED ::1:2525; connect ECONNREFUSED 127.0.0.1:2525",
      },
    });
  });

  it("captures nothing on a successful send", async () => {
    sendMail.mockResolvedValueOnce(undefined);
    await sendAuthMail(MAIL, envFor());
    expect(sendMail).toHaveBeenCalledExactlyOnceWith({
      from: "auth@example.com",
      ...MAIL,
    });
    expect(captureException).not.toHaveBeenCalled();
  });

  it("tags a quota-suspect failure and carries the SMTP response code", async () => {
    const failure = Object.assign(new Error("message rejected"), {
      responseCode: 451,
      response: "451 4.7.1 daily quota exceeded",
    });
    sendMail.mockRejectedValueOnce(failure);
    await expect(sendAuthMail(MAIL, envFor())).rejects.toBeInstanceOf(AuthMailDeliveryError);
    expect(captureException).toHaveBeenCalledExactlyOnceWith(failure, {
      tags: { mail_path: "auth", mail_quota_suspect: true, smtp_response_code: 451 },
    });
  });

  it("a quota mention in the message alone is enough for suspicion", async () => {
    const failure = new Error("monthly quota exhausted");
    sendMail.mockRejectedValueOnce(failure);
    await expect(sendAuthMail(MAIL, envFor())).rejects.toBeInstanceOf(AuthMailDeliveryError);
    expect(captureException).toHaveBeenCalledExactlyOnceWith(failure, {
      tags: { mail_path: "auth", mail_quota_suspect: true },
    });
  });

  it("rejects suppressed addresses with EmailSuppressedError before calling the transporter (AC14)", async () => {
    transport.createTransport.mockClear();
    transport.sendMail.mockClear();
    await expect(
      sendAuthMail(
        { to: "bounced@example.com", subject: "s", text: "t" },
        SMTP_ENV,
        async () => true,
      ),
    ).rejects.toBeInstanceOf(EmailSuppressedError);
    expect(transport.createTransport).not.toHaveBeenCalled();
    expect(transport.sendMail).not.toHaveBeenCalled();
    expect(receiptLines()).toEqual([]);
  });

  it("passes mail with HTML to the transporter as multipart", async () => {
    transport.sendMail.mockClear();
    const multipart = { ...MAIL, html: "<!doctype html><html><body>t</body></html>" };
    await sendAuthMail(multipart, envFor());
    expect(transport.sendMail).toHaveBeenCalledExactlyOnceWith({
      from: "auth@example.com",
      ...multipart,
    });
  });
});

describe("sendAuthMail receipt line", () => {
  it("writes the Message-ID and the server's reply once for an accepted mail", async () => {
    sendMail.mockResolvedValueOnce({
      messageId: "<3f0c9a52-1b7e@mail.example.com>",
      response: "250 2.0.0 Ok: queued as 4bQ1xYz",
    });
    await sendAuthMail(MAIL, envFor());
    expect(receiptLines()).toEqual([
      'auth mail accepted: message_id=<3f0c9a52-1b7e@mail.example.com> response="250 2.0.0 Ok: queued as 4bQ1xYz"',
    ]);
  });

  it("masks a recipient the reply quotes, in any spelling", async () => {
    sendMail.mockResolvedValueOnce({
      messageId: "<id-1@mail.example.com>",
      response: "250 2.1.5 <x@example.com> ok, also X@Example.COM queued as 77aa",
    });
    await sendAuthMail(MAIL, envFor());
    const [line] = receiptLines();
    expect(line).toBe(
      'auth mail accepted: message_id=<id-1@mail.example.com> response="250 2.1.5 <[email]> ok, also [email] queued as 77aa"',
    );
    expect(line?.toLowerCase()).not.toContain(MAIL.to);
  });

  it("keeps a long multi-line reply on one line of at most 200 reply characters, masked before it is cut", async () => {
    const head = "250-first line 250-second tabbed 250 ";
    const pad = "x".repeat(190 - head.length);
    // A cut at 200 before the mask would keep the whole local part and drop the `@`.
    const reply = `250-first line\r\n250-second\ttabbed\n250 ${pad} straddler@example.com ${"y".repeat(400)}`;
    sendMail.mockResolvedValueOnce({ messageId: "<id-2@mail.example.com>", response: reply });
    await sendAuthMail(MAIL, envFor());
    const lines = receiptLines();
    expect(lines).toHaveLength(1);
    const prefix = 'auth mail accepted: message_id=<id-2@mail.example.com> response="';
    expect(lines[0]).toBe(`${prefix}${head}${pad} [email] y"`);
    expect(lines[0]).not.toMatch(/[\r\n\t]/);
  });

  it.each([
    ["no result at all", undefined],
    ["an empty result", {}],
    ["empty strings", { messageId: "", response: "" }],
  ])("resolves and writes `-` for both values on %s", async (_name, info) => {
    sendMail.mockResolvedValueOnce(info);
    await expect(sendAuthMail(MAIL, envFor())).resolves.toBeUndefined();
    expect(receiptLines()).toEqual(["auth mail accepted: message_id=- response=-"]);
  });

  it("a result that throws when it is read still resolves and leaves the line", async () => {
    const info = {
      messageId: "<id-3@mail.example.com>",
      get response(): string {
        throw new Error("unreadable");
      },
    };
    sendMail.mockResolvedValueOnce(info);
    await expect(sendAuthMail(MAIL, envFor())).resolves.toBeUndefined();
    expect(receiptLines()).toEqual([
      "auth mail accepted: message_id=<id-3@mail.example.com> response=-",
    ]);
  });
});

describe("isEmailSuppressedError", () => {
  it("detects the error directly, through cause or via a wrapped EMAIL_SUPPRESSED marker and rejects unrelated errors", () => {
    const suppressed = new EmailSuppressedError("x@example.com");
    expect(isEmailSuppressedError(suppressed)).toBe(true);
    expect(isEmailSuppressedError(new Error("wrapper", { cause: suppressed }))).toBe(true);
    expect(isEmailSuppressedError(new Error("EMAIL_SUPPRESSED: recipient refused by ledger"))).toBe(
      true,
    );
    expect(isEmailSuppressedError(new Error("smtp timeout"))).toBe(false);
    expect(isEmailSuppressedError("EMAIL_SUPPRESSED")).toBe(false);
    expect(isEmailSuppressedError(null)).toBe(false);
  });
});

describe("isAuthMailDeliveryError", () => {
  it("detects the error directly, through cause or via a wrapped AUTH_MAIL_DELIVERY_FAILED marker and rejects unrelated errors", () => {
    const delivery = new AuthMailDeliveryError(new Error("connect ETIMEDOUT"));
    expect(isAuthMailDeliveryError(delivery)).toBe(true);
    expect(isAuthMailDeliveryError(new Error("wrapper", { cause: delivery }))).toBe(true);
    expect(
      isAuthMailDeliveryError(new Error("AUTH_MAIL_DELIVERY_FAILED: rewrapped by a framework")),
    ).toBe(true);
    expect(isAuthMailDeliveryError(new EmailSuppressedError("x@example.com"))).toBe(false);
    expect(isAuthMailDeliveryError(new Error("smtp timeout"))).toBe(false);
    expect(isAuthMailDeliveryError("AUTH_MAIL_DELIVERY_FAILED")).toBe(false);
    expect(isAuthMailDeliveryError(null)).toBe(false);
  });
});

describe("collectAuthMailFailure", () => {
  it("carries a delivery failure out even when the runner swallows the throw", async () => {
    const original = new Error("greeting never received");
    sendMail.mockRejectedValueOnce(original);
    const env = envFor();
    const { result, mailFailure } = await collectAuthMailFailure(async () => {
      // A better-auth send path awaits the hook but log-and-drops rejections.
      await sendAuthMail(MAIL, env).catch(() => {});
      return "swallowed" as const;
    });
    expect(result).toBe("swallowed");
    expect(mailFailure).toBeInstanceOf(AuthMailDeliveryError);
    expect(mailFailure?.cause).toMatchObject({ message: original.message });
  });

  it("reports no failure on a successful send, and passes fn's exceptions through", async () => {
    const clean = await collectAuthMailFailure(async () => {
      await sendAuthMail(MAIL, envFor());
      return "sent" as const;
    });
    expect(clean).toEqual({ result: "sent", mailFailure: undefined });

    const unrelated = new Error("not a mail problem");
    await expect(
      collectAuthMailFailure(async () => {
        throw unrelated;
      }),
    ).rejects.toBe(unrelated);
  });
});

import { inspect } from "node:util";
import { describe, expect, it, vi } from "vitest";
import type { SendSmsInput } from "../types";
import { deleteViaTwilio, sendViaTwilio } from "./twilio";

const CONFIG = {
  provider: "twilio",
  accountSid: "ACxxxxxxxx",
  credential: { kind: "api_key", keySid: "SKxxxxxxxx", keySecret: "key-secret" },
  from: "+15005550006",
  statusCallbackUrl: null,
} as const;

/** The self-host compatibility shape: the account's own Auth Token. */
const AUTH_TOKEN_CONFIG = {
  provider: "twilio",
  accountSid: "ACxxxxxxxx",
  credential: { kind: "auth_token", authToken: "token-secret" },
  from: "+15005550006",
  statusCallbackUrl: null,
} as const;

const CALLBACK_SECRET = "cb-secret-planted";
const CALLBACK_CONFIG = {
  ...CONFIG,
  statusCallbackUrl: `https://matchwire:${CALLBACK_SECRET}@backend.example.com/webhooks/twilio/sms-status`,
} as const;

const INPUT: SendSmsInput = {
  to: "+818012345678",
  body: "code 123456",
  purpose: "verification",
  personId: "person-1",
};

function jsonResponse(status: number, body: unknown): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json" },
  });
}

describe("sendViaTwilio request shape", () => {
  it("posts basic-auth form-encoded To/From/Body to the account's Messages endpoint — the key pair signs as SK…:secret", async () => {
    const fetchFn = vi.fn(async () => jsonResponse(201, { sid: "SM123" }));
    await sendViaTwilio(CONFIG, INPUT, fetchFn);

    expect(fetchFn).toHaveBeenCalledOnce();
    const [url, init] = fetchFn.mock.calls[0] as unknown as [string, RequestInit];
    expect(url).toBe("https://api.twilio.com/2010-04-01/Accounts/ACxxxxxxxx/Messages.json");
    expect(init.method).toBe("POST");

    const headers = init.headers as Record<string, string>;
    expect(headers["content-type"]).toBe("application/x-www-form-urlencoded");
    const authorization = headers.authorization ?? "";
    expect(authorization).toMatch(/^Basic /);
    expect(Buffer.from(authorization.slice("Basic ".length), "base64").toString()).toBe(
      "SKxxxxxxxx:key-secret",
    );

    const form = new URLSearchParams(init.body as string);
    expect(form.get("To")).toBe("+818012345678");
    expect(form.get("From")).toBe("+15005550006");
    expect(form.get("Body")).toBe("code 123456");
    expect(form.has("StatusCallback")).toBe(false);
  });

  it("adds StatusCallback to the form when the config carries a callback URL", async () => {
    const fetchFn = vi.fn(async () => jsonResponse(201, { sid: "SM123" }));
    await sendViaTwilio(CALLBACK_CONFIG, INPUT, fetchFn);
    const [, init] = fetchFn.mock.calls[0] as unknown as [string, RequestInit];
    const form = new URLSearchParams(init.body as string);
    expect(form.get("StatusCallback")).toBe(CALLBACK_CONFIG.statusCallbackUrl);
    expect(form.get("To")).toBe("+818012345678");
  });

  it("signs the auth-token shape as AC…:token against the same account endpoint", async () => {
    const fetchFn = vi.fn(async () => jsonResponse(201, { sid: "SM123" }));
    await sendViaTwilio(AUTH_TOKEN_CONFIG, INPUT, fetchFn);

    const [url, init] = fetchFn.mock.calls[0] as unknown as [string, RequestInit];
    expect(url).toBe("https://api.twilio.com/2010-04-01/Accounts/ACxxxxxxxx/Messages.json");
    const authorization = (init.headers as Record<string, string>).authorization ?? "";
    expect(Buffer.from(authorization.slice("Basic ".length), "base64").toString()).toBe(
      "ACxxxxxxxx:token-secret",
    );
  });
});

describe("sendViaTwilio status bands", () => {
  it("returns sent with the provider message id on 2xx", async () => {
    await expect(
      sendViaTwilio(CONFIG, INPUT, async () => jsonResponse(201, { sid: "SM123" })),
    ).resolves.toEqual({ status: "sent", provider: "twilio", providerMessageId: "SM123" });
  });

  it("returns failed (permanent) on a non-transient 4xx without throwing", async () => {
    await expect(
      sendViaTwilio(CONFIG, INPUT, async () =>
        jsonResponse(400, { code: 21211, message: "Invalid 'To' Phone Number" }),
      ),
    ).resolves.toEqual({
      status: "failed",
      band: "permanent",
      detail: `twilio 400 (code 21211: "Invalid 'To' Phone Number")`,
    });
  });

  it("degrades the permanent detail to the status when the body is unreadable", async () => {
    await expect(
      sendViaTwilio(CONFIG, INPUT, async () => new Response("gateway soup", { status: 404 })),
    ).resolves.toEqual({ status: "failed", band: "permanent", detail: "twilio 404" });
  });

  it("bounds the external error message — an oversized one degrades to the status, never rides the detail", async () => {
    await expect(
      sendViaTwilio(CONFIG, INPUT, async () =>
        jsonResponse(400, { code: 21211, message: "x".repeat(5000) }),
      ),
    ).resolves.toEqual({ status: "failed", band: "permanent", detail: "twilio 400" });
  });

  it("keeps the callback secret out of the transient throw and the permanent detail", async () => {
    let message = "";
    try {
      await sendViaTwilio(CALLBACK_CONFIG, INPUT, async () => jsonResponse(503, { code: 20503 }));
    } catch (error) {
      message = error instanceof Error ? error.message : String(error);
    }
    expect(message).toContain("transient sms delivery failure: twilio 503");
    expect(message).not.toContain(CALLBACK_SECRET);
    const failed = await sendViaTwilio(CALLBACK_CONFIG, INPUT, async () =>
      jsonResponse(400, { code: 21211, message: "Invalid 'To' Phone Number" }),
    );
    expect(JSON.stringify(failed)).not.toContain(CALLBACK_SECRET);
    expect(JSON.stringify(failed)).not.toContain("backend.example.com");
  });

  it("masks a provider message that echoes the callback URL — the secret never reaches a throw or a detail", async () => {
    const echo = `Invalid StatusCallback URL: ${CALLBACK_CONFIG.statusCallbackUrl}`;
    const failed = await sendViaTwilio(CALLBACK_CONFIG, INPUT, async () =>
      jsonResponse(400, { code: 21609, message: echo }),
    );
    expect(JSON.stringify(failed)).not.toContain(CALLBACK_SECRET);
    expect(JSON.stringify(failed)).toContain("[status callback]");
    let message = "";
    try {
      await sendViaTwilio(CALLBACK_CONFIG, INPUT, async () =>
        jsonResponse(503, { code: 21609, message: echo }),
      );
    } catch (error) {
      message = error instanceof Error ? error.message : String(error);
    }
    expect(message).toContain("[status callback]");
    expect(message).not.toContain(CALLBACK_SECRET);
  });

  it("keeps the destination number out of the throw and the permanent detail when the provider quotes it", async () => {
    const reply = { code: 21408, message: `Not enabled for the 'To' number: ${INPUT.to}` };
    const digits = INPUT.to.slice(1);
    const thrown = await sendViaTwilio(CONFIG, INPUT, async () => jsonResponse(503, reply)).then(
      () => undefined,
      (error: unknown) => error,
    );
    expect(thrown).toBeInstanceOf(Error);
    expect((thrown as Error).message).not.toContain(digits);
    expect((thrown as Error).stack).not.toContain(digits);
    expect(inspect(thrown, { depth: null, showHidden: true })).not.toContain(digits);
    expect((thrown as Error).message).toBe(
      `transient sms delivery failure: twilio 503 (code 21408: "Not enabled for the 'To' number: [number]")`,
    );
    const failed = await sendViaTwilio(CONFIG, INPUT, async () => jsonResponse(400, reply));
    expect(JSON.stringify(failed)).not.toContain(digits);
    expect(failed).toEqual({
      status: "failed",
      band: "permanent",
      detail: `twilio 400 (code 21408: "Not enabled for the 'To' number: [number]")`,
    });
  });

  it.each([429, 408, 500, 503])("throws on transient status %i", async (status) => {
    await expect(
      sendViaTwilio(CONFIG, INPUT, async () => jsonResponse(status, {})),
    ).rejects.toThrow(`transient sms delivery failure: twilio ${status}`);
  });

  it("lets network trouble propagate", async () => {
    await expect(
      sendViaTwilio(CONFIG, INPUT, async () => {
        throw new TypeError("fetch failed");
      }),
    ).rejects.toThrow("fetch failed");
  });

  it("throws on a 2xx whose body does not carry a message sid", async () => {
    await expect(
      sendViaTwilio(CONFIG, INPUT, async () => jsonResponse(201, { unexpected: true })),
    ).rejects.toThrow();
  });
});

describe("deleteViaTwilio", () => {
  const SID = `SM${"0a".repeat(16)}`;

  it.each([
    ["the key pair", CONFIG, "SKxxxxxxxx:key-secret"],
    ["the auth token", AUTH_TOKEN_CONFIG, "ACxxxxxxxx:token-secret"],
  ])(
    "sends one DELETE for the message's own record, signed with %s",
    async (_label, config, credential) => {
      const fetchFn = vi.fn(async () => new Response(null, { status: 204 }));
      await expect(deleteViaTwilio(config, SID, fetchFn)).resolves.toBeUndefined();

      expect(fetchFn).toHaveBeenCalledOnce();
      const [url, init] = fetchFn.mock.calls[0] as unknown as [string, RequestInit];
      expect(url).toBe(
        `https://api.twilio.com/2010-04-01/Accounts/ACxxxxxxxx/Messages/SM${"0a".repeat(16)}.json`,
      );
      expect(init.method).toBe("DELETE");
      expect(init.body).toBeUndefined();
      const authorization = (init.headers as Record<string, string>).authorization ?? "";
      expect(Buffer.from(authorization.slice("Basic ".length), "base64").toString()).toBe(
        credential,
      );
    },
  );

  it("takes a record that is already gone as deleted", async () => {
    await expect(
      deleteViaTwilio(CONFIG, SID, async () => jsonResponse(404, { code: 20404 })),
    ).resolves.toBeUndefined();
  });

  it.each([
    [401, 20003],
    [403, 70051],
    [409, 20009],
    [429, 20429],
    [503, 20503],
    // A success that is not the documented answer proves no deletion.
    [200, undefined],
  ])("throws on %i with the status and the code alone", async (status, code) => {
    const error = await deleteViaTwilio(CONFIG, SID, async () =>
      jsonResponse(status, { code, message: `Message ${SID} to +818012345678 was refused` }),
    ).then(
      () => undefined,
      (thrown: unknown) => thrown,
    );
    expect(error).toBeInstanceOf(Error);
    // Equality, so neither the sid nor the provider's words can ride along.
    expect((error as Error).message).toBe(
      `sms record deletion failed: twilio ${status}${code === undefined ? "" : ` (code ${code})`}`,
    );
  });

  it("lets network trouble propagate", async () => {
    await expect(
      deleteViaTwilio(CONFIG, SID, async () => {
        throw new TypeError("fetch failed");
      }),
    ).rejects.toThrow("fetch failed");
  });

  it.each([
    ["empty", ""],
    ["another resource's sid", `PN${"0a".repeat(16)}`],
    ["too short", "SM123"],
    ["a path", `${SID}/Media`],
    ["a trailing line", `${SID}\n`],
  ])(
    "calls nothing for an id that is not a message sid (%s), and does not repeat it",
    async (_label, id) => {
      const fetchFn = vi.fn();
      const error = await deleteViaTwilio(CONFIG, id, fetchFn).then(
        () => undefined,
        (thrown: unknown) => thrown,
      );
      expect((error as Error).message).toBe(
        "sms record deletion failed: the stored id is not a twilio message sid",
      );
      expect(fetchFn).not.toHaveBeenCalled();
    },
  );
});

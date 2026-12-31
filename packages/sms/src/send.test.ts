import { afterEach, describe, expect, it, vi } from "vitest";
import { sendSms } from "./send";
import type { SendSmsInput, SmsSpendStore } from "./types";

const INPUT: SendSmsInput = {
  to: "+818012345678",
  body: "code 123456",
  purpose: "verification",
  personId: "person-1",
};

const LOG_ENV = { MW_SMS_PROVIDER: "log" };

const TWILIO_ENV = {
  MW_SMS_PROVIDER: "twilio",
  MW_SMS_TWILIO_ACCOUNT_SID: "ACxxxxxxxx",
  MW_SMS_TWILIO_API_KEY_SID: "SKxxxxxxxx",
  MW_SMS_TWILIO_API_KEY_SECRET: "key-secret",
  MW_SMS_TWILIO_FROM: "+15005550006",
};

/** The self-host compatibility shape: the account's own Auth Token. */
const TWILIO_AUTH_TOKEN_ENV = {
  MW_SMS_PROVIDER: "twilio",
  MW_SMS_TWILIO_ACCOUNT_SID: "ACxxxxxxxx",
  MW_SMS_TWILIO_AUTH_TOKEN: "token-secret",
  MW_SMS_TWILIO_FROM: "+15005550006",
};

interface CountingStore extends SmsSpendStore {
  reads: { personId: string; now: Date }[];
  records: { personId: string; now: Date }[];
}

function countingStore(attempts = 0): CountingStore {
  const store: CountingStore = {
    reads: [],
    records: [],
    async attemptsForDay(personId, now) {
      store.reads.push({ personId, now });
      return attempts;
    },
    async recordAttempt(personId, now) {
      store.records.push({ personId, now });
    },
  };
  return store;
}

/** Proves a code path never touches the counter at all. */
const untouchableStore = new Proxy({} as SmsSpendStore, {
  get() {
    throw new Error("the guardrail must not reach the spend store");
  },
});

function jsonResponse(status: number, body: unknown): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json" },
  });
}

afterEach(() => {
  vi.restoreAllMocks();
});

describe("sendSms guardrails", () => {
  it("refuses without throwing — and without touching the store — when SMS env is unset", async () => {
    await expect(sendSms(INPUT, { store: untouchableStore, env: {} })).resolves.toEqual({
      status: "refused",
      reason: "not_configured",
    });
  });

  it.each(["09012345678", "+8180123456789012345", "", "+0123456789"])(
    "refuses a non-E.164 destination %j",
    async (to) => {
      await expect(
        sendSms({ ...INPUT, to }, { store: untouchableStore, env: LOG_ENV }),
      ).resolves.toEqual({ status: "refused", reason: "invalid_to" });
    },
  );

  it("allows only +81 under the default allowlist and refuses other countries", async () => {
    vi.spyOn(console, "info").mockImplementation(() => {});
    const store = countingStore();
    await expect(sendSms(INPUT, { store, env: LOG_ENV })).resolves.toEqual({
      status: "sent",
      provider: "log",
    });
    await expect(
      sendSms({ ...INPUT, to: "+12025550123" }, { store: untouchableStore, env: LOG_ENV }),
    ).resolves.toEqual({ status: "refused", reason: "country_not_allowed" });
  });

  it("opens a destination country via MW_SMS_ALLOWED_COUNTRIES", async () => {
    vi.spyOn(console, "info").mockImplementation(() => {});
    const store = countingStore();
    await expect(
      sendSms(
        { ...INPUT, to: "+12025550123" },
        { store, env: { ...LOG_ENV, MW_SMS_ALLOWED_COUNTRIES: "JP,US" } },
      ),
    ).resolves.toEqual({ status: "sent", provider: "log" });
  });

  it("fails loudly at send time on an unassigned allowlist country", async () => {
    await expect(
      sendSms(INPUT, {
        store: untouchableStore,
        env: { ...LOG_ENV, MW_SMS_ALLOWED_COUNTRIES: "XX" },
      }),
    ).rejects.toThrow('"XX"');
  });

  it("refuses at the per-person daily cap and forwards personId/now to the store read", async () => {
    const now = new Date("2026-09-01T03:00:00Z");
    const atCap = countingStore(10);
    await expect(sendSms(INPUT, { store: atCap, env: LOG_ENV, now })).resolves.toEqual({
      status: "refused",
      reason: "daily_limit_exceeded",
    });
    expect(atCap.reads).toEqual([{ personId: "person-1", now }]);
    expect(atCap.records).toEqual([]);

    vi.spyOn(console, "info").mockImplementation(() => {});
    const underCap = countingStore(9);
    await expect(sendSms(INPUT, { store: underCap, env: LOG_ENV, now })).resolves.toMatchObject({
      status: "sent",
    });
  });

  it("treats limit 0 as stop-all and never reaches the store", async () => {
    await expect(
      sendSms(INPUT, {
        store: untouchableStore,
        env: { ...LOG_ENV, MW_SMS_DAILY_LIMIT_PER_PERSON: "0" },
      }),
    ).resolves.toEqual({ status: "refused", reason: "daily_limit_exceeded" });
  });
});

describe("sendSms attempt charging", () => {
  it("charges a successful log send", async () => {
    vi.spyOn(console, "info").mockImplementation(() => {});
    const now = new Date("2026-09-01T03:00:00Z");
    const store = countingStore();
    await sendSms(INPUT, { store, env: LOG_ENV, now });
    expect(store.records).toEqual([{ personId: "person-1", now }]);
  });

  it("charges a permanent driver failure", async () => {
    const store = countingStore();
    const result = await sendSms(INPUT, {
      store,
      env: { ...TWILIO_ENV, MW_SMS_ALLOWED_COUNTRIES: "JP" },
      fetchFn: async () => jsonResponse(400, { code: 21211, message: "Invalid 'To'" }),
    });
    expect(result.status).toBe("failed");
    expect(store.records).toHaveLength(1);
  });

  it("charges before the driver runs — a failing ledger fails closed (throws) instead of risking a double-send", async () => {
    const fetchFn = vi.fn();
    const store: SmsSpendStore = {
      attemptsForDay: async () => 0,
      recordAttempt: async () => {
        throw new Error("ledger down");
      },
    };
    await expect(sendSms(INPUT, { store, env: TWILIO_ENV, fetchFn })).rejects.toThrow(
      "ledger down",
    );
    expect(fetchFn).not.toHaveBeenCalled();
  });

  it("charges a throwing (transient) driver attempt", async () => {
    const store = countingStore();
    await expect(
      sendSms(INPUT, {
        store,
        env: TWILIO_ENV,
        fetchFn: async () => jsonResponse(503, {}),
      }),
    ).rejects.toThrow("transient");
    expect(store.records).toHaveLength(1);
  });
});

describe("sendSms twilio driver", () => {
  it.each([
    ["api_key", TWILIO_ENV, "SKxxxxxxxx:key-secret"],
    ["auth_token", TWILIO_AUTH_TOKEN_ENV, "ACxxxxxxxx:token-secret"],
  ])("sends through twilio with the %s credential shape", async (_kind, env, expectedBasic) => {
    const fetchFn = vi.fn(async () => jsonResponse(201, { sid: "SM123" }));
    await expect(sendSms(INPUT, { store: countingStore(), env, fetchFn })).resolves.toEqual({
      status: "sent",
      provider: "twilio",
      providerMessageId: "SM123",
    });
    const [, init] = fetchFn.mock.calls[0] as unknown as [string, RequestInit];
    const authorization = (init.headers as Record<string, string>).authorization ?? "";
    expect(Buffer.from(authorization.slice("Basic ".length), "base64").toString()).toBe(
      expectedBasic,
    );
  });
});

describe("sendSms log driver", () => {
  it("prints destination, purpose and body, and succeeds", async () => {
    const info = vi.spyOn(console, "info").mockImplementation(() => {});
    await expect(sendSms(INPUT, { store: countingStore(), env: LOG_ENV })).resolves.toEqual({
      status: "sent",
      provider: "log",
    });
    expect(info).toHaveBeenCalledOnce();
    const line = info.mock.calls[0]?.[0] as string;
    expect(line).toContain("sms:log");
    expect(line).toContain('"+818012345678"');
    expect(line).toContain("purpose=verification");
    expect(line).toContain('"code 123456"');
  });
});

describe("sendSms failure observation seam", () => {
  it("reports a permanent failure with a number-free context", async () => {
    const onSendFailure = vi.fn();
    await sendSms(INPUT, {
      store: countingStore(),
      env: TWILIO_ENV,
      fetchFn: async () => jsonResponse(400, { code: 21211 }),
      onSendFailure,
    });
    expect(onSendFailure).toHaveBeenCalledOnce();
    const [error, context] = onSendFailure.mock.calls[0] ?? [];
    expect(String(error)).toContain("21211");
    expect(context).toEqual({ personId: "person-1", purpose: "verification", provider: "twilio" });
    expect(JSON.stringify(context)).not.toContain("+81");
  });

  it("stays silent on refusals and successes", async () => {
    vi.spyOn(console, "info").mockImplementation(() => {});
    const onSendFailure = vi.fn();
    await sendSms(INPUT, { store: untouchableStore, env: {}, onSendFailure });
    await sendSms(INPUT, { store: countingStore(), env: LOG_ENV, onSendFailure });
    expect(onSendFailure).not.toHaveBeenCalled();
  });

  it("swallows a throwing observer and still returns the permanent outcome", async () => {
    const result = await sendSms(INPUT, {
      store: countingStore(),
      env: TWILIO_ENV,
      fetchFn: async () => jsonResponse(400, {}),
      onSendFailure: () => {
        throw new Error("observer exploded");
      },
    });
    expect(result.status).toBe("failed");
  });
});

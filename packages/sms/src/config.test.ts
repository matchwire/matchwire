import { describe, expect, it } from "vitest";
import {
  isSmsConfigured,
  resolveSmsConfig,
  resolveSmsDailyLimit,
  SMS_DAILY_LIMIT_DEFAULT,
} from "./config";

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

describe("resolveSmsConfig", () => {
  it("answers null when the provider variable is unset or empty (quiet absence)", () => {
    expect(resolveSmsConfig({})).toBeNull();
    expect(resolveSmsConfig({ MW_SMS_PROVIDER: "" })).toBeNull();
  });

  it("resolves the log driver from the provider variable alone", () => {
    expect(resolveSmsConfig({ MW_SMS_PROVIDER: "log" })).toEqual({ provider: "log" });
  });

  it("resolves twilio's api_key shape from the key pair (no auth token)", () => {
    expect(resolveSmsConfig(TWILIO_ENV)).toEqual({
      provider: "twilio",
      accountSid: "ACxxxxxxxx",
      credential: { kind: "api_key", keySid: "SKxxxxxxxx", keySecret: "key-secret" },
      from: "+15005550006",
      statusCallbackUrl: null,
    });
  });

  it("treats an empty auth token beside the key pair as unset — the .env.example line left blank", () => {
    expect(resolveSmsConfig({ ...TWILIO_ENV, MW_SMS_TWILIO_AUTH_TOKEN: "" })).toMatchObject({
      credential: { kind: "api_key" },
    });
  });

  it("resolves twilio's auth_token shape from the auth token alone (self-host compatibility)", () => {
    expect(resolveSmsConfig(TWILIO_AUTH_TOKEN_ENV)).toEqual({
      provider: "twilio",
      accountSid: "ACxxxxxxxx",
      credential: { kind: "auth_token", authToken: "token-secret" },
      from: "+15005550006",
      statusCallbackUrl: null,
    });
  });

  it("refuses the key pair and the auth token together, naming every variable", () => {
    const env = { ...TWILIO_ENV, MW_SMS_TWILIO_AUTH_TOKEN: "token-secret" };
    expect(() => resolveSmsConfig(env)).toThrow(
      /MW_SMS_TWILIO_API_KEY_SID.*MW_SMS_TWILIO_API_KEY_SECRET.*MW_SMS_TWILIO_AUTH_TOKEN/,
    );
  });

  it("refuses half a key pair beside the auth token too — an empty half is still a named pair", () => {
    const env = {
      ...TWILIO_AUTH_TOKEN_ENV,
      MW_SMS_TWILIO_API_KEY_SID: "SKxxxxxxxx",
      MW_SMS_TWILIO_API_KEY_SECRET: "",
    };
    expect(() => resolveSmsConfig(env)).toThrow("MW_SMS_TWILIO_AUTH_TOKEN");
  });

  it.each([
    ["MW_SMS_TWILIO_API_KEY_SID", "MW_SMS_TWILIO_API_KEY_SECRET"],
    ["MW_SMS_TWILIO_API_KEY_SECRET", "MW_SMS_TWILIO_API_KEY_SID"],
  ])(
    "fails loudly when only half the key pair is set — %s missing, naming it",
    (missing, present) => {
      const env = { ...TWILIO_ENV, [missing]: undefined };
      expect(() => resolveSmsConfig(env)).toThrow(missing);
      expect(() => resolveSmsConfig(env)).toThrow(present);
      expect(() => resolveSmsConfig({ ...TWILIO_ENV, [missing]: "" })).toThrow(missing);
    },
  );

  it("fails loudly when neither credential shape is set, naming the recommended key pair", () => {
    const env = {
      ...TWILIO_ENV,
      MW_SMS_TWILIO_API_KEY_SID: undefined,
      MW_SMS_TWILIO_API_KEY_SECRET: undefined,
    };
    expect(() => resolveSmsConfig(env)).toThrow(
      /MW_SMS_TWILIO_API_KEY_SID and MW_SMS_TWILIO_API_KEY_SECRET must be set/,
    );
  });

  it.each(["MW_SMS_TWILIO_ACCOUNT_SID", "MW_SMS_TWILIO_FROM"])(
    "fails loudly when twilio is named but %s is missing",
    (name) => {
      expect(() => resolveSmsConfig({ ...TWILIO_ENV, [name]: undefined })).toThrow(name);
      expect(() => resolveSmsConfig({ ...TWILIO_AUTH_TOKEN_ENV, [name]: undefined })).toThrow(name);
    },
  );

  it("fails loudly on an unknown provider value, quoting it", () => {
    expect(() => resolveSmsConfig({ MW_SMS_PROVIDER: "twillio" })).toThrow('"twillio"');
  });
});

describe("resolveSmsConfig delivery-status callback", () => {
  const CALLBACK_ENV = {
    ...TWILIO_ENV,
    MW_SMS_STATUS_CALLBACK_SECRET: "cb-secret",
    MW_PUBLIC_BACKEND_URL: "https://backend.example.com/some/path?x=1",
  };

  it("builds the Basic-credentialed callback URL from the backend origin alone — the path is dropped", () => {
    expect(resolveSmsConfig(CALLBACK_ENV)).toMatchObject({
      statusCallbackUrl:
        "https://matchwire:cb-secret@backend.example.com/webhooks/twilio/sms-status",
    });
  });

  it("keeps an explicit port and percent-encodes a secret that needs it", () => {
    expect(
      resolveSmsConfig({
        ...CALLBACK_ENV,
        MW_PUBLIC_BACKEND_URL: "https://backend.example.com:8443",
        MW_SMS_STATUS_CALLBACK_SECRET: "a b@c",
      }),
    ).toMatchObject({
      statusCallbackUrl:
        "https://matchwire:a%20b%40c@backend.example.com:8443/webhooks/twilio/sms-status",
    });
  });

  it("answers null for the callback when the secret is unset or empty — sends unchanged, no throw", () => {
    expect(
      resolveSmsConfig({ ...TWILIO_ENV, MW_PUBLIC_BACKEND_URL: "http://localhost:8080" }),
    ).toMatchObject({
      statusCallbackUrl: null,
    });
    expect(resolveSmsConfig({ ...CALLBACK_ENV, MW_SMS_STATUS_CALLBACK_SECRET: "" })).toMatchObject({
      statusCallbackUrl: null,
    });
  });

  it.each([
    ["unset", undefined],
    ["unparsable", "not a url"],
    ["plain http", "http://backend.example.com"],
  ])(
    "fails loudly, naming both variables, when the secret is set but the backend origin is %s",
    (_label, url) => {
      const env = { ...CALLBACK_ENV, MW_PUBLIC_BACKEND_URL: url };
      expect(() => resolveSmsConfig(env)).toThrow("MW_PUBLIC_BACKEND_URL");
      expect(() => resolveSmsConfig(env)).toThrow("MW_SMS_STATUS_CALLBACK_SECRET");
      expect(isSmsConfigured(env)).toBe(false);
    },
  );

  it("never lets the secret into the thrown message", () => {
    let message = "";
    try {
      resolveSmsConfig({ ...CALLBACK_ENV, MW_PUBLIC_BACKEND_URL: undefined });
    } catch (error) {
      message = error instanceof Error ? error.message : String(error);
    }
    expect(message).toContain("MW_PUBLIC_BACKEND_URL");
    expect(message).not.toContain("cb-secret");
  });

  it("is twilio-only: the log driver carries no callback", () => {
    expect(
      resolveSmsConfig({
        MW_SMS_PROVIDER: "log",
        MW_SMS_STATUS_CALLBACK_SECRET: "cb-secret",
        MW_PUBLIC_BACKEND_URL: "http://localhost:8080",
      }),
    ).toEqual({ provider: "log" });
  });
});

describe("isSmsConfigured", () => {
  it("answers false when unset and true for each resolvable driver and credential shape", () => {
    expect(isSmsConfigured({})).toBe(false);
    expect(isSmsConfigured({ MW_SMS_PROVIDER: "log" })).toBe(true);
    expect(isSmsConfigured(TWILIO_ENV)).toBe(true);
    expect(isSmsConfigured(TWILIO_AUTH_TOKEN_ENV)).toBe(true);
  });

  it("never throws — a named-but-broken configuration answers false", () => {
    expect(isSmsConfigured({ MW_SMS_PROVIDER: "twillio" })).toBe(false);
    expect(isSmsConfigured({ ...TWILIO_ENV, MW_SMS_TWILIO_AUTH_TOKEN: "token-secret" })).toBe(
      false,
    );
    expect(isSmsConfigured({ ...TWILIO_ENV, MW_SMS_TWILIO_API_KEY_SID: undefined })).toBe(false);
    expect(isSmsConfigured({ ...TWILIO_ENV, MW_SMS_TWILIO_API_KEY_SECRET: undefined })).toBe(false);
    expect(
      isSmsConfigured({
        ...TWILIO_ENV,
        MW_SMS_TWILIO_API_KEY_SID: undefined,
        MW_SMS_TWILIO_API_KEY_SECRET: undefined,
      }),
    ).toBe(false);
    expect(isSmsConfigured({ ...TWILIO_AUTH_TOKEN_ENV, MW_SMS_TWILIO_FROM: undefined })).toBe(
      false,
    );
  });
});

describe("resolveSmsDailyLimit", () => {
  it("defaults when unset", () => {
    expect(resolveSmsDailyLimit({})).toBe(SMS_DAILY_LIMIT_DEFAULT);
  });

  it("accepts in-range integers, 0 included — the deliberate stop-all switch", () => {
    expect(resolveSmsDailyLimit({ MW_SMS_DAILY_LIMIT_PER_PERSON: "0" })).toBe(0);
    expect(resolveSmsDailyLimit({ MW_SMS_DAILY_LIMIT_PER_PERSON: "7" })).toBe(7);
    expect(resolveSmsDailyLimit({ MW_SMS_DAILY_LIMIT_PER_PERSON: "1000" })).toBe(1000);
  });

  it.each(["abc", "-1", "2.5", " 3", "", "1001"])(
    "fails loudly on %j, naming the setting",
    (raw) => {
      expect(() => resolveSmsDailyLimit({ MW_SMS_DAILY_LIMIT_PER_PERSON: raw })).toThrow(
        "MW_SMS_DAILY_LIMIT_PER_PERSON",
      );
    },
  );
});

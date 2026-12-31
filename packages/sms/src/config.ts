import { SMS_STATUS_CALLBACK_PATH, SMS_STATUS_CALLBACK_USERNAME } from "./status-callback";

/**
 * The SMS env contract (ADR-0213). One driver-selection variable plus the
 * selected driver's own credentials. Unset provider = the platform capability
 * is quietly absent (the storage/cache/connectors shape): `isSmsConfigured()`
 * answers false and `sendSms` refuses without throwing, so a self-host with no
 * SMS provider runs untouched. A provider that IS named but broken (unknown
 * value, missing credentials) is a misconfiguration and fails loudly at the
 * use site instead of silently degrading.
 */

const SMS_PROVIDER_ENV = "MW_SMS_PROVIDER";
const SMS_PROVIDERS = ["twilio", "log"] as const;
export type SmsProvider = (typeof SMS_PROVIDERS)[number];

const SMS_TWILIO_ACCOUNT_SID_ENV = "MW_SMS_TWILIO_ACCOUNT_SID";
/**
 * The recommended credential: a Standard API Key (`SK…` + secret) the app
 * sends with, revocable without touching the account's Auth Token.
 * Not a send-only scope — a Twilio Standard key reaches every REST API except
 * Accounts and Keys; what it buys over the token is per-key revocation.
 */
const SMS_TWILIO_API_KEY_SID_ENV = "MW_SMS_TWILIO_API_KEY_SID";
const SMS_TWILIO_API_KEY_SECRET_ENV = "MW_SMS_TWILIO_API_KEY_SECRET";
/**
 * The account's all-powerful Auth Token — accepted as a self-host's own
 * credential, never recommended, and never combined with the key pair.
 */
const SMS_TWILIO_AUTH_TOKEN_ENV = "MW_SMS_TWILIO_AUTH_TOKEN";
const SMS_TWILIO_FROM_ENV = "MW_SMS_TWILIO_FROM";
/**
 * Set this credential to send a per-message callback URL. The receiver uses it to
 * authenticate status updates.
 */
export const SMS_STATUS_CALLBACK_SECRET_ENV = "MW_SMS_STATUS_CALLBACK_SECRET";
/**
 * Where the receiver lives — the backend's public origin, the same variable
 * the connection panels and OAuth discovery already read. Only its
 * origin is used; any path on it is dropped.
 */
const PUBLIC_BACKEND_URL_ENV = "MW_PUBLIC_BACKEND_URL";

export type SmsEnv = Record<string, string | undefined>;

/**
 * What the driver authenticates WITH — discriminated, so the driver never
 * guesses which pair it holds. The Account SID stays in the request URL for
 * both shapes; only the Basic-auth username/password differ.
 */
type TwilioCredential =
  | { kind: "api_key"; keySid: string; keySecret: string }
  | { kind: "auth_token"; authToken: string };

export type SmsConfig =
  | { provider: "log" }
  | {
      provider: "twilio";
      accountSid: string;
      credential: TwilioCredential;
      from: string;
      /**
       * The `StatusCallback` URL each send carries —
       * `https://matchwire:<secret>@<backend host>/webhooks/twilio/sms-status`
       * — or `null` when the callback secret is unset. Holds the secret, so it
       * never appears in a thrown message or a returned detail.
       */
      statusCallbackUrl: string | null;
    };

function readEnv(env: SmsEnv, name: string): string | undefined {
  const value = env[name];
  return value === undefined || value === "" ? undefined : value;
}

function requireEnv(env: SmsEnv, name: string): string {
  const value = readEnv(env, name);
  if (value === undefined) {
    throw new Error(`${name} must be set when ${SMS_PROVIDER_ENV} selects twilio`);
  }
  return value;
}

/**
 * Exactly one credential shape, named in full when it is not: both shapes at
 * once is a conflict this layer refuses to arbitrate (picking one silently
 * would hide an operator's mistake until the wrong credential is revoked), a
 * half key pair names its missing half, and no shape at all names the
 * recommended pair.
 */
function resolveTwilioCredential(env: SmsEnv): TwilioCredential {
  const keySid = readEnv(env, SMS_TWILIO_API_KEY_SID_ENV);
  const keySecret = readEnv(env, SMS_TWILIO_API_KEY_SECRET_ENV);
  const authToken = readEnv(env, SMS_TWILIO_AUTH_TOKEN_ENV);
  const keyPairNamed = keySid !== undefined || keySecret !== undefined;
  if (keyPairNamed && authToken !== undefined) {
    throw new Error(
      `${SMS_TWILIO_API_KEY_SID_ENV}/${SMS_TWILIO_API_KEY_SECRET_ENV} and ${SMS_TWILIO_AUTH_TOKEN_ENV} are both set — keep exactly one credential shape (the API key pair is the recommended one)`,
    );
  }
  const hasApiKeyPair = keySid !== undefined && keySecret !== undefined;
  if (hasApiKeyPair) {
    return { kind: "api_key", keySid, keySecret };
  }
  if (keyPairNamed) {
    const missing =
      keySid === undefined ? SMS_TWILIO_API_KEY_SID_ENV : SMS_TWILIO_API_KEY_SECRET_ENV;
    const present =
      keySid === undefined ? SMS_TWILIO_API_KEY_SECRET_ENV : SMS_TWILIO_API_KEY_SID_ENV;
    throw new Error(
      `${missing} must be set alongside ${present} when ${SMS_PROVIDER_ENV} selects twilio`,
    );
  }
  if (authToken !== undefined) {
    return { kind: "auth_token", authToken };
  }
  throw new Error(
    `${SMS_TWILIO_API_KEY_SID_ENV} and ${SMS_TWILIO_API_KEY_SECRET_ENV} must be set when ${SMS_PROVIDER_ENV} selects twilio (${SMS_TWILIO_AUTH_TOKEN_ENV} is accepted instead, not recommended)`,
  );
}

/**
 * The callback URL the twilio driver hands to every send, or `null` when
 * the secret is unset (quiet absence). A secret WITHOUT a usable backend
 * origin — missing, unparsable, or not https (Twilio posts to https only,
 * and the userinfo credential must never travel in clear) — is a named-but-
 * broken configuration and fails loudly, naming both variables.
 */
function resolveStatusCallbackUrl(env: SmsEnv): string | null {
  const secret = readEnv(env, SMS_STATUS_CALLBACK_SECRET_ENV);
  if (secret === undefined) {
    return null;
  }
  const backend = readEnv(env, PUBLIC_BACKEND_URL_ENV);
  let origin: URL | null = null;
  try {
    origin = new URL(backend ?? "");
  } catch {
    origin = null;
  }
  if (origin === null || origin.protocol !== "https:") {
    throw new Error(
      `${PUBLIC_BACKEND_URL_ENV} must be an https origin when ${SMS_STATUS_CALLBACK_SECRET_ENV} is set (the delivery-status receiver lives on the backend)`,
    );
  }
  const url = new URL(SMS_STATUS_CALLBACK_PATH, origin.origin);
  url.username = SMS_STATUS_CALLBACK_USERNAME;
  url.password = secret;
  return url.href;
}

/**
 * The use-site accessor: `null` when the provider variable is unset or empty
 * (the quiet-absence case), a resolved config otherwise — and a throw for a
 * named-but-broken configuration.
 */
export function resolveSmsConfig(env: SmsEnv = process.env): SmsConfig | null {
  const raw = env[SMS_PROVIDER_ENV];
  if (raw === undefined || raw === "") {
    return null;
  }
  if (raw === "log") {
    return { provider: "log" };
  }
  if (raw === "twilio") {
    return {
      provider: "twilio",
      accountSid: requireEnv(env, SMS_TWILIO_ACCOUNT_SID_ENV),
      credential: resolveTwilioCredential(env),
      from: requireEnv(env, SMS_TWILIO_FROM_ENV),
      statusCallbackUrl: resolveStatusCallbackUrl(env),
    };
  }
  throw new Error(
    `${SMS_PROVIDER_ENV} must be one of ${SMS_PROVIDERS.join(", ")}, got ${JSON.stringify(raw)}`,
  );
}

/**
 * Never throws — callers use it to HIDE the capability, not to fail it. A
 * broken-but-named configuration still answers false here; the loud failure
 * belongs to the use site (`resolveSmsConfig`/`sendSms`).
 */
export function isSmsConfigured(env: SmsEnv = process.env): boolean {
  try {
    return resolveSmsConfig(env) !== null;
  } catch {
    return false;
  }
}

const SMS_DAILY_LIMIT_ENV = "MW_SMS_DAILY_LIMIT_PER_PERSON";
export const SMS_DAILY_LIMIT_DEFAULT = 10;
const SMS_DAILY_LIMIT_MIN = 0;
const SMS_DAILY_LIMIT_MAX = 1000;

/** Digits only — rejects signs, decimals, whitespace, and the empty string. */
const INTEGER_PATTERN = /^\d+$/;

function isDailyLimitOutOfRange(value: number) {
  return value < SMS_DAILY_LIMIT_MIN || value > SMS_DAILY_LIMIT_MAX;
}

/**
 * Per-person daily attempt cap. Unset = the default; `0` is a VALID value —
 * the deliberate stop-all switch (the LLM daily-budget floor); anything else
 * non-integer or out of range throws, quoting the offending value, because a
 * misconfigured cost guardrail must fail loudly, never silently fall back.
 */
export function resolveSmsDailyLimit(env: SmsEnv = process.env): number {
  const raw = env[SMS_DAILY_LIMIT_ENV];
  if (raw === undefined) {
    return SMS_DAILY_LIMIT_DEFAULT;
  }
  if (!INTEGER_PATTERN.test(raw)) {
    throw new Error(
      `${SMS_DAILY_LIMIT_ENV} must be an integer between ${SMS_DAILY_LIMIT_MIN} and ${SMS_DAILY_LIMIT_MAX}, got ${JSON.stringify(raw)}`,
    );
  }
  const value = Number.parseInt(raw, 10);
  if (isDailyLimitOutOfRange(value)) {
    throw new Error(
      `${SMS_DAILY_LIMIT_ENV} must be an integer between ${SMS_DAILY_LIMIT_MIN} and ${SMS_DAILY_LIMIT_MAX}, got ${raw}`,
    );
  }
  return value;
}

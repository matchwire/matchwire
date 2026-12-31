import {
  cancelPhoneVerification,
  candidateAuthUsers,
  createSmsSpendStore,
  type Database,
  deletePhone,
  getDb,
  getPhoneState,
  registerPhoneContactUse,
  resendPhoneVerification,
  startPhoneVerification,
  verifyPhoneCode,
} from "@matchwire/db";
import { eq } from "drizzle-orm";
import { supportedLocaleSchema } from "@matchwire/schema";
import {
  isSmsConfigured,
  resolveAllowedCountries,
  SMS_ALLOWED_COUNTRIES_ENV,
  type SendSmsInput,
  sendSms,
} from "@matchwire/sms";
import { getFixedTForLocale } from "./i18n/i18next.server";
import { recordCodeSendReceipt } from "./sms-code-send-receipt.server";

/**
 * The entry route decides whether the number may receive contact messages. Use the stored
 * locale and return delivery refusals as translatable errors so the person knows when no
 * code was sent.
 */

/** Seams for tests (the avatar `AvatarStorageDeps` pattern). */
export interface PhoneServiceDeps {
  smsConfigured?: () => boolean;
  send?: typeof sendSms;
  now?: () => Date;
  /** The handle the send's ledgers (spend, receipt) are written through — tests inject one that cannot reach a table. */
  db?: () => Database;
}

type PhoneSendErrorCode =
  | "sms_unconfigured"
  | "invalid_phone"
  | "country_not_allowed"
  | "daily_limit_exceeded"
  | "send_transient"
  | "send_permanent";

/** The allowed calling codes — the one env read the settings tab, the enrolment lane, and the display formatter share. */
export function allowedPhoneCountries(): readonly { alpha2: string; callingCode: string }[] {
  return resolveAllowedCountries(process.env[SMS_ALLOWED_COUNTRIES_ENV]);
}

interface PhonePendingView {
  /** E.164 destination the code stage names. */
  phone: string;
  /** ISO instant the countdown runs against. */
  expiresAt: string;
  resendsRemaining: number;
}

export interface PhoneView {
  /** False omits the phone row entirely (the avatar storage degrade shape). */
  smsConfigured: boolean;
  /** The country-code select's options — derived from the send allowlist (R10). */
  allowedCountries: readonly { alpha2: string; callingCode: string }[];
  /** The account's verified number, or null. */
  phone: string | null;
  /** False = auth-only: the row offers only the one promote verb (D-014). */
  contactUse: boolean;
  /** True arms the delete confirm's consequence copy (D-015). */
  twoFactorEnabled: boolean;
  pending: PhonePendingView | null;
}

/** The account tab loader's read. */
export async function loadPhoneView(
  personId: string,
  deps: PhoneServiceDeps = {},
): Promise<PhoneView> {
  if (!(deps.smsConfigured ?? isSmsConfigured)()) {
    return {
      smsConfigured: false,
      allowedCountries: [],
      phone: null,
      contactUse: false,
      twoFactorEnabled: false,
      pending: null,
    };
  }
  const state = await getPhoneState(getDb(), personId);
  const [user] = await getDb()
    .select({ twoFactorEnabled: candidateAuthUsers.twoFactorEnabled })
    .from(candidateAuthUsers)
    .where(eq(candidateAuthUsers.personId, personId))
    .limit(1);
  return {
    smsConfigured: true,
    allowedCountries: allowedPhoneCountries(),
    phone: state.phone,
    contactUse: state.contactUse,
    twoFactorEnabled: user?.twoFactorEnabled === true,
    pending:
      state.pending === null
        ? null
        : {
            phone: state.pending.phone,
            expiresAt: state.pending.expiresAt.toISOString(),
            resendsRemaining: state.pending.resendsRemaining,
          },
  };
}

/**
 * Normalize a country-code + national-number pair to E.164: digits only,
 * the national trunk prefix (leading zeros) stripped. The zero-stripping is
 * a trunk-prefix assumption that holds for the allowlisted plans (JP's 090
 * → +8190); a plan that keeps its leading zero in E.164 (e.g. IT) would
 * need a per-plan rule before being allowlisted. Returns null for anything
 * the E.164 general form cannot carry — the db choke and `sendSms`'s own
 * `invalid_to` remain the backstops.
 */
export function normalizePhoneNumber(callingCode: string, national: string): string | null {
  if (!/^[1-9]\d{0,2}$/.test(callingCode)) return null;
  const digits = national.replace(/[\s\-().]/g, "");
  if (!/^\d+$/.test(digits)) return null;
  const significant = digits.replace(/^0+/, "");
  if (significant.length === 0) return null;
  const candidate = `+${callingCode}${significant}`;
  return /^\+[1-9]\d{1,14}$/.test(candidate) ? candidate : null;
}

/** Thrown from the delivery callback so the choke takes its request write back. */
class PhoneSmsRefusedError extends Error {
  override name = "PhoneSmsRefusedError";
  constructor(readonly code: PhoneSendErrorCode) {
    super(`sms delivery refused: ${code}`);
  }
}

function renderVerificationSmsBody(locale: string, code: string): string {
  const parsed = supportedLocaleSchema.safeParse(locale);
  const t = getFixedTForLocale(parsed.success ? parsed.data : "en");
  // Full literal key — i18next-cli extracts statically.
  return t("settings:phone.sms.verificationBody", { code });
}

function makeDeliver(personId: string, deps: PhoneServiceDeps) {
  const db = deps.db ?? getDb;
  return async (delivery: { code: string; phone: string; locale: string }) => {
    const input: SendSmsInput = {
      to: delivery.phone,
      body: renderVerificationSmsBody(delivery.locale, delivery.code),
      purpose: "verification",
      personId,
    };
    const result = await (deps.send ?? sendSms)(input, {
      store: createSmsSpendStore(db()),
      onSendFailure: (error, context) => {
        console.warn("phone: sms delivery failed", context, error);
      },
    });
    if (result.status === "refused") {
      const code: PhoneSendErrorCode =
        result.reason === "not_configured"
          ? "sms_unconfigured"
          : result.reason === "invalid_to"
            ? "invalid_phone"
            : result.reason;
      throw new PhoneSmsRefusedError(code);
    }
    if (result.status === "failed") {
      throw new PhoneSmsRefusedError("send_permanent");
    }
    if (result.providerMessageId !== undefined) {
      await recordCodeSendReceipt(db, {
        personId,
        purpose: "verification",
        providerMessageId: result.providerMessageId,
      });
    }
  };
}

/** Runs `fn`, mapping SMS refusals and transient throws to error codes. */
async function withSendErrors<T>(
  fn: () => Promise<T>,
): Promise<T | { ok: false; error: PhoneSendErrorCode }> {
  try {
    return await fn();
  } catch (error) {
    if (error instanceof PhoneSmsRefusedError) {
      return { ok: false, error: error.code };
    }
    if (error instanceof RangeError) {
      return { ok: false, error: "invalid_phone" };
    }
    // Anything else escaping the SMS band is a transient delivery failure
    // (network, timeout, 5xx/429) — retryable, and said so (AC2).
    console.warn("phone: transient sms delivery failure", error);
    return { ok: false, error: "send_transient" };
  }
}

/** HTTP status per phone error code: caps 429, delivery faults 502, else 400. */
export function phoneErrorStatus(error: string): number {
  if (error === "daily_limit_exceeded") return 429;
  if (error === "send_transient" || error === "send_permanent") return 502;
  return 400;
}

export type StartPhoneResult = { ok: true } | { ok: false; error: PhoneSendErrorCode };

/**
 * Account settings declare contact use. Second-factor enrollment passes the candidate's
 * own choice.
 */
export async function startPhoneForPerson(
  input: { personId: string; callingCode: string; nationalNumber: string; contactUse: boolean },
  deps: PhoneServiceDeps = {},
): Promise<StartPhoneResult> {
  if (!(deps.smsConfigured ?? isSmsConfigured)()) {
    return { ok: false, error: "sms_unconfigured" };
  }
  if (!allowedPhoneCountries().some((entry) => entry.callingCode === input.callingCode)) {
    return { ok: false, error: "country_not_allowed" };
  }
  const phone = normalizePhoneNumber(input.callingCode, input.nationalNumber);
  if (phone === null) {
    return { ok: false, error: "invalid_phone" };
  }
  return await withSendErrors(async () => {
    await startPhoneVerification(
      getDb(),
      { personId: input.personId, phone, contactUse: input.contactUse, now: deps.now?.() },
      makeDeliver(input.personId, deps),
    );
    return { ok: true as const };
  });
}

export type ResendPhoneResult =
  | { ok: true }
  | { ok: false; error: PhoneSendErrorCode | "no_active_request" | "resend_exhausted" };

export async function resendPhoneForPerson(
  personId: string,
  deps: PhoneServiceDeps = {},
): Promise<ResendPhoneResult> {
  if (!(deps.smsConfigured ?? isSmsConfigured)()) {
    return { ok: false, error: "sms_unconfigured" };
  }
  return await withSendErrors(async () => {
    const result = await resendPhoneVerification(
      getDb(),
      { personId, now: deps.now?.() },
      makeDeliver(personId, deps),
    );
    if (result.outcome === "sent") return { ok: true as const };
    return { ok: false as const, error: result.outcome };
  });
}

export type VerifyPhoneResult =
  | { ok: true }
  | { ok: false; error: "invalid_code" | "expired" | "attempts_exhausted" | "no_active_request" };

export async function verifyPhoneForPerson(
  input: { personId: string; code: string },
  deps: PhoneServiceDeps = {},
): Promise<VerifyPhoneResult> {
  const code = input.code.trim();
  if (!/^\d{6}$/.test(code)) {
    return { ok: false, error: "invalid_code" };
  }
  const result = await verifyPhoneCode(getDb(), {
    personId: input.personId,
    code,
    now: deps.now?.(),
  });
  if (result.outcome === "verified") return { ok: true };
  return { ok: false, error: result.outcome };
}

export type RegisterPhoneContactResult = { ok: true } | { ok: false; error: "no_phone" };

/** Promote an auth-only number to a contact channel — no re-verification (D-018). */
export async function registerPhoneContactForPerson(
  personId: string,
): Promise<RegisterPhoneContactResult> {
  const result = await registerPhoneContactUse(getDb(), { personId });
  if (result.outcome === "registered") return { ok: true };
  return { ok: false, error: "no_phone" };
}

/** Clear the account's number and any in-flight request (armed confirm's verb). */
export async function deletePhoneForPerson(personId: string): Promise<{ ok: true }> {
  await deletePhone(getDb(), { personId });
  return { ok: true };
}

/** Discard the in-flight request — the code stage's cancel is a server-side fact. */
export async function cancelPhoneForPerson(personId: string): Promise<{ ok: true }> {
  await cancelPhoneVerification(getDb(), { personId });
  return { ok: true };
}

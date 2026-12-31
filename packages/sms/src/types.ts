import type { SmsProvider } from "./config";

export type SmsPurpose = "verification" | "two_factor" | "reminder";

export interface SendSmsInput {
  /** Destination in E.164 form (`+` + up to 15 digits). */
  to: string;
  /** Message body — wording belongs to the consuming feature, not this layer. */
  body: string;
  purpose: SmsPurpose;
  /** The person whose per-day cap this attempt spends. */
  personId: string;
}

type SmsRefusalReason =
  | "not_configured"
  | "invalid_to"
  | "country_not_allowed"
  | "daily_limit_exceeded";

/**
 * The structured outcome band (ADR-0106): `sent` and `refused` and permanent
 * `failed` RETURN; transient driver trouble (network, timeout, 429, 5xx)
 * THROWS so the caller's retry machinery owns the schedule.
 */
export type SmsSendResult =
  | { status: "sent"; provider: SmsProvider; providerMessageId?: string }
  | { status: "refused"; reason: SmsRefusalReason }
  | { status: "failed"; band: "permanent"; detail: string };

/**
 * The per-person daily attempt counter, injected by the caller — the ledger
 * implementation lives in `@matchwire/db` (`sms_spend_ledger`); this package
 * stays database-free.
 */
export interface SmsSpendStore {
  attemptsForDay(personId: string, now: Date): Promise<number>;
  recordAttempt(personId: string, now: Date): Promise<void>;
}

/** Handed to `onSendFailure` — deliberately free of the destination number. */
export interface SmsFailureContext {
  personId: string;
  purpose: SmsPurpose;
  provider: SmsProvider;
}

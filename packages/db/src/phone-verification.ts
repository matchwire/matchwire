import { createHash, randomInt } from "node:crypto";
import { and, eq, isNotNull, isNull, lt, sql } from "drizzle-orm";
import { UUID_PATTERN } from "./ids";
import {
  candidateAuthTwoFactors,
  candidateAuthUsers,
  persons,
  phoneVerificationRequests,
} from "./schema";
import { type AnyDb, type OuterDb, withTransaction } from "./transaction";

/**
 * Phone verification: the ONE writer of
 * `phone_verification_requests` and of the `persons` phone columns. A
 * number reaches the account only through {@link verifyPhoneCode} consuming
 * a request in the SAME transaction (D-008: only verified values are
 * stored); the purpose lane (`contactUse`, D-012) rides the request row and
 * is applied atomically on consume. Codes are generated here, handed to
 * `deliver` in plaintext exactly once, and stored sha256-only — ADR-0213
 * places generation, expiry and attempt caps in this feature, on top of
 * `@matchwire/sms`'s transport-side cost floors.
 */

/** 10 minutes (D-024) — one SMS round trip, not a standing credential. */
export const PHONE_VERIFICATION_TTL_MS = 10 * 60 * 1000;

/** Failed entries per request; the cap kills the request, not the account. */
export const PHONE_VERIFICATION_MAX_ATTEMPTS = 5;

/** Resends per request; past it the person starts over from the input stage. */
export const PHONE_VERIFICATION_MAX_RESENDS = 3;

/** Expired-unconsumed rows are purged this long AFTER their expiry. */
export const PHONE_VERIFICATION_EXPIRED_RETENTION_MS = 24 * 60 * 60 * 1000;

/** Consumed rows are purged this long after consumption (forensic grace). */
export const PHONE_VERIFICATION_CONSUMED_RETENTION_MS = 7 * 24 * 60 * 60 * 1000;

/** "+" then 1-15 digits, no leading zero — the E.164 general form. */
const E164_PATTERN = /^\+[1-9]\d{1,14}$/;

/**
 * Binding the row id into the digest kills replay: a code lifted from one
 * request (or one resend generation) hashes differently under any other id,
 * and a replaced code dies with the hash swap.
 */
export function hashPhoneVerificationCode(requestId: string, code: string): string {
  return createHash("sha256").update(`${requestId}:${code}`).digest("hex");
}

function generateCode(): string {
  return randomInt(0, 1_000_000).toString().padStart(6, "0");
}

function assertPersonId(personId: string): void {
  if (!UUID_PATTERN.test(personId)) {
    throw new RangeError(`person id ${JSON.stringify(personId)} is not a UUID`);
  }
}

export interface PhoneVerificationDelivery {
  /** Plaintext 6-digit code — appears once, inside the SMS body. */
  code: string;
  /** E.164 destination. */
  phone: string;
  /** The person's stored locale — the SMS body renders in it (ADR-0164). */
  locale: string;
  personId: string;
}

export interface StartedPhoneVerification {
  requestId: string;
  phone: string;
  expiresAt: Date;
}

/**
 * What a writer leaves behind when its delivery failed and the write it made
 * could not be taken back: the function and the row, and nothing a person
 * supplied — no number, no code, and not the error's message (a constraint
 * detail can quote the row's values).
 */
function warnUndoIncomplete(writer: string, requestId: string): void {
  console.warn(`${writer}: the request written before a failed delivery was not restored`, {
    requestId,
  });
}

/**
 * Write (or replace) the pending verification, commit, and only then hand
 * the plaintext code to `deliver`: while the SMS is on its way this function
 * holds no transaction and no connection, so `db` is an {@link OuterDb} — a
 * transaction-typed handle is refused at compile time and the send cannot
 * ride inside a caller's open transaction. A re-start replaces the pending
 * row in place — old code dead, new code live, active rows ≤ 1 by the
 * partial unique index (race-safe via `ON CONFLICT … WHERE consumed_at IS
 * NULL`).
 *
 * A refused or failed SMS takes this call's own write back, so the form
 * error is retryable and no undeliverable pending row squats on the person:
 * the row is deleted when none was pending before, and otherwise put back as
 * it was — the code that was delivered earlier verifies again. The undo is
 * one statement that matches the row only while it still carries THIS call's
 * code and is unconsumed; a row a later call rewrote is left alone. When the
 * undo itself fails the caller still receives `deliver`'s error, and the row
 * stays as written — the code stage's resend and cancel are the way out.
 *
 * That holds for one call at a time. No lock is held across the send, so
 * two overlapping calls for one person each undo against what they read:
 * when both deliveries fail, the earlier call's write can be what the later
 * undo puts back, and a first-time start that overlaps another can read
 * "none before" and delete. The person sees the form error either way, and
 * resend, cancel or a new start replaces whatever is left.
 */
export async function startPhoneVerification(
  db: OuterDb,
  input: { personId: string; phone: string; contactUse: boolean; now?: Date },
  deliver: (delivery: PhoneVerificationDelivery) => Promise<void>,
): Promise<StartedPhoneVerification> {
  assertPersonId(input.personId);
  if (!E164_PATTERN.test(input.phone)) {
    throw new RangeError(`phone ${JSON.stringify(input.phone)} is not E.164`);
  }
  const now = input.now ?? new Date();
  const code = generateCode();
  const expiresAt = new Date(now.getTime() + PHONE_VERIFICATION_TTL_MS);
  const written = await withTransaction(db, async (tx) => {
    const [person] = await tx
      .select({ locale: persons.locale })
      .from(persons)
      .where(eq(persons.id, input.personId))
      .limit(1);
    if (person === undefined) {
      throw new RangeError(`person ${input.personId} does not exist`);
    }
    // What a failed delivery puts back. The lock keeps the row as read until
    // this transaction's own write lands on it.
    const [previous] = await tx
      .select({
        phone: phoneVerificationRequests.phone,
        codeHash: phoneVerificationRequests.codeHash,
        contactUse: phoneVerificationRequests.contactUse,
        attemptCount: phoneVerificationRequests.attemptCount,
        resendCount: phoneVerificationRequests.resendCount,
        expiresAt: phoneVerificationRequests.expiresAt,
      })
      .from(phoneVerificationRequests)
      .where(
        and(
          eq(phoneVerificationRequests.personId, input.personId),
          isNull(phoneVerificationRequests.consumedAt),
        ),
      )
      .for("update")
      .limit(1);
    // The hash binds to the row id, which ON CONFLICT keeps — so hash after
    // the write, in a second statement, against the returned id.
    const [row] = await tx
      .insert(phoneVerificationRequests)
      .values({
        personId: input.personId,
        phone: input.phone,
        codeHash: "pending",
        contactUse: input.contactUse,
        expiresAt,
      })
      .onConflictDoUpdate({
        target: phoneVerificationRequests.personId,
        targetWhere: sql`${phoneVerificationRequests.consumedAt} IS NULL`,
        set: {
          phone: input.phone,
          codeHash: "pending",
          contactUse: input.contactUse,
          attemptCount: 0,
          resendCount: 0,
          expiresAt,
          updatedAt: sql`now()`,
        },
      })
      .returning({ id: phoneVerificationRequests.id });
    if (row === undefined) throw new Error("phone verification insert returned no row");
    const codeHash = hashPhoneVerificationCode(row.id, code);
    await tx
      .update(phoneVerificationRequests)
      .set({ codeHash, updatedAt: sql`now()` })
      .where(eq(phoneVerificationRequests.id, row.id));
    return { requestId: row.id, codeHash, locale: person.locale, previous };
  });
  try {
    await deliver({
      code,
      phone: input.phone,
      locale: written.locale,
      personId: input.personId,
    });
  } catch (error) {
    const stillOwn = and(
      eq(phoneVerificationRequests.id, written.requestId),
      eq(phoneVerificationRequests.codeHash, written.codeHash),
      isNull(phoneVerificationRequests.consumedAt),
    );
    try {
      if (written.previous === undefined) {
        await db.delete(phoneVerificationRequests).where(stillOwn);
      } else {
        await db
          .update(phoneVerificationRequests)
          .set({ ...written.previous, updatedAt: sql`now()` })
          .where(stillOwn);
      }
    } catch {
      warnUndoIncomplete("startPhoneVerification", written.requestId);
    }
    throw error;
  }
  return { requestId: written.requestId, phone: input.phone, expiresAt };
}

export type ResendPhoneVerificationResult =
  | { outcome: "sent"; phone: string; expiresAt: Date; resendsRemaining: number }
  | { outcome: "no_active_request" }
  | { outcome: "resend_exhausted" };

/**
 * Replace the active request's code and expiry in place, commit, and only
 * then re-deliver — the old code never verifies again (its hash is
 * overwritten), and no transaction or connection is held while the SMS is on
 * its way (`db` is an {@link OuterDb}, as for
 * {@link startPhoneVerification}). Allowed on an expired request (the resend
 * IS the recovery for expiry); refused past
 * {@link PHONE_VERIFICATION_MAX_RESENDS}, where the person starts over from
 * the input stage. A refused or failed SMS puts the code, the expiry and
 * both counters back as they were — it spends no resend, and the code that
 * was delivered earlier verifies again — under the same one-statement,
 * still-this-call's-code rule as the start. When that undo itself fails the
 * caller still receives `deliver`'s error and the resend stays spent.
 *
 * That holds for one call at a time, as for the start: a failed resend
 * whose row a later resend has already rewritten leaves that row alone, so
 * its count stays spent, and when the later delivery then fails too, the
 * code its undo puts back is the earlier resend's, which never arrived.
 */
export async function resendPhoneVerification(
  db: OuterDb,
  input: { personId: string; now?: Date },
  deliver: (delivery: PhoneVerificationDelivery) => Promise<void>,
): Promise<ResendPhoneVerificationResult> {
  assertPersonId(input.personId);
  const now = input.now ?? new Date();
  const code = generateCode();
  const expiresAt = new Date(now.getTime() + PHONE_VERIFICATION_TTL_MS);
  const written = await withTransaction(db, async (tx) => {
    const [row] = await tx
      .select({
        id: phoneVerificationRequests.id,
        phone: phoneVerificationRequests.phone,
        codeHash: phoneVerificationRequests.codeHash,
        attemptCount: phoneVerificationRequests.attemptCount,
        resendCount: phoneVerificationRequests.resendCount,
        expiresAt: phoneVerificationRequests.expiresAt,
      })
      .from(phoneVerificationRequests)
      .where(
        and(
          eq(phoneVerificationRequests.personId, input.personId),
          isNull(phoneVerificationRequests.consumedAt),
        ),
      )
      .for("update")
      .limit(1);
    if (row === undefined) return { outcome: "no_active_request" as const };
    if (row.resendCount >= PHONE_VERIFICATION_MAX_RESENDS) {
      return { outcome: "resend_exhausted" as const };
    }
    const [person] = await tx
      .select({ locale: persons.locale })
      .from(persons)
      .where(eq(persons.id, input.personId))
      .limit(1);
    if (person === undefined) return { outcome: "no_active_request" as const };
    const codeHash = hashPhoneVerificationCode(row.id, code);
    await tx
      .update(phoneVerificationRequests)
      .set({
        codeHash,
        attemptCount: 0,
        resendCount: row.resendCount + 1,
        expiresAt,
        updatedAt: sql`now()`,
      })
      .where(eq(phoneVerificationRequests.id, row.id));
    return { outcome: "written" as const, codeHash, locale: person.locale, previous: row };
  });
  if (written.outcome !== "written") return written;
  const { previous } = written;
  try {
    await deliver({
      code,
      phone: previous.phone,
      locale: written.locale,
      personId: input.personId,
    });
  } catch (error) {
    try {
      await db
        .update(phoneVerificationRequests)
        .set({
          codeHash: previous.codeHash,
          attemptCount: previous.attemptCount,
          resendCount: previous.resendCount,
          expiresAt: previous.expiresAt,
          updatedAt: sql`now()`,
        })
        .where(
          and(
            eq(phoneVerificationRequests.id, previous.id),
            eq(phoneVerificationRequests.codeHash, written.codeHash),
            isNull(phoneVerificationRequests.consumedAt),
          ),
        );
    } catch {
      warnUndoIncomplete("resendPhoneVerification", previous.id);
    }
    throw error;
  }
  return {
    outcome: "sent",
    phone: previous.phone,
    expiresAt,
    resendsRemaining: PHONE_VERIFICATION_MAX_RESENDS - previous.resendCount - 1,
  };
}

export type VerifyPhoneCodeResult =
  | { outcome: "verified"; phone: string; contactUse: boolean }
  | { outcome: "invalid_code"; attemptsRemaining: number }
  | { outcome: "expired" }
  | { outcome: "attempts_exhausted" }
  | { outcome: "no_active_request" };

/**
 * Check the code and, on a match, consume the request and reflect the
 * account in ONE transaction (`persons.phone` + `phone_contact_use` from
 * the request's lane declaration, `consumed_at` stamped): there is no
 * instant where a verified number exists without its purpose. Row lock
 * (`FOR UPDATE`) serializes parallel submissions — the loser re-reads the
 * consumed/incremented row. Expired or attempt-capped
 * requests never verify, with any code.
 */
export async function verifyPhoneCode(
  db: AnyDb,
  input: { personId: string; code: string; now?: Date },
): Promise<VerifyPhoneCodeResult> {
  assertPersonId(input.personId);
  const now = input.now ?? new Date();
  return await withTransaction(db, async (tx) => {
    const [row] = await tx
      .select()
      .from(phoneVerificationRequests)
      .where(
        and(
          eq(phoneVerificationRequests.personId, input.personId),
          isNull(phoneVerificationRequests.consumedAt),
        ),
      )
      .for("update")
      .limit(1);
    if (row === undefined) return { outcome: "no_active_request" };
    if (row.expiresAt.getTime() < now.getTime()) return { outcome: "expired" };
    if (row.attemptCount >= PHONE_VERIFICATION_MAX_ATTEMPTS) {
      return { outcome: "attempts_exhausted" };
    }
    if (hashPhoneVerificationCode(row.id, input.code) !== row.codeHash) {
      const attemptCount = row.attemptCount + 1;
      await tx
        .update(phoneVerificationRequests)
        .set({ attemptCount, updatedAt: sql`now()` })
        .where(eq(phoneVerificationRequests.id, row.id));
      return {
        outcome: "invalid_code",
        attemptsRemaining: PHONE_VERIFICATION_MAX_ATTEMPTS - attemptCount,
      };
    }
    await tx
      .update(phoneVerificationRequests)
      .set({ consumedAt: now, updatedAt: sql`now()` })
      .where(eq(phoneVerificationRequests.id, row.id));
    await tx
      .update(persons)
      .set({
        phone: row.phone,
        phoneContactUse: row.contactUse,
        updatedAt: sql`now()`,
      })
      .where(eq(persons.id, input.personId));
    return { outcome: "verified", phone: row.phone, contactUse: row.contactUse };
  });
}

export type RegisterPhoneContactUseResult = { outcome: "registered" } | { outcome: "no_phone" };

/**
 * Promote an auth-only number to a contact channel WITHOUT re-verification
 * (D-018: the number already proved it reaches the person at registration;
 * consent, not liveness, is what changes here). No-op refusal when no
 * verified number exists.
 */
export async function registerPhoneContactUse(
  db: AnyDb,
  input: { personId: string },
): Promise<RegisterPhoneContactUseResult> {
  assertPersonId(input.personId);
  return await withTransaction(db, async (tx) => {
    const updated = await tx
      .update(persons)
      .set({ phoneContactUse: true, updatedAt: sql`now()` })
      .where(and(eq(persons.id, input.personId), isNotNull(persons.phone)))
      .returning({ id: persons.id });
    return updated.length === 0 ? { outcome: "no_phone" } : { outcome: "registered" };
  });
}

/**
 * Clear the account's number (both columns), discard any in-flight
 * request, AND disable the candidate's SMS second factor, in one
 * transaction (D-015): the number IS the second factor's channel,
 * so deleting it with 2FA left on would manufacture a lockout at the next
 * sign-in. Idempotent — deleting an absent number (or clearing an absent
 * enrollment) is a no-op, not an error. Staff-realm tables are untouched.
 */
export async function deletePhone(db: AnyDb, input: { personId: string }): Promise<void> {
  assertPersonId(input.personId);
  await withTransaction(db, async (tx) => {
    await tx
      .update(persons)
      .set({ phone: null, phoneContactUse: false, updatedAt: sql`now()` })
      .where(eq(persons.id, input.personId));
    await tx
      .delete(phoneVerificationRequests)
      .where(
        and(
          eq(phoneVerificationRequests.personId, input.personId),
          isNull(phoneVerificationRequests.consumedAt),
        ),
      );
    const [user] = await tx
      .select({ id: candidateAuthUsers.id })
      .from(candidateAuthUsers)
      .where(eq(candidateAuthUsers.personId, input.personId))
      .limit(1);
    if (user !== undefined) {
      await tx
        .update(candidateAuthUsers)
        .set({ twoFactorEnabled: false })
        .where(eq(candidateAuthUsers.id, user.id));
      await tx.delete(candidateAuthTwoFactors).where(eq(candidateAuthTwoFactors.userId, user.id));
    }
  });
}

/**
 * Discard the in-flight request (the code stage's cancel): the server
 * decides the row's stage from the active request, so cancel must be a
 * server-side fact or the stage would resurrect on the next load.
 */
export async function cancelPhoneVerification(
  db: AnyDb,
  input: { personId: string },
): Promise<void> {
  assertPersonId(input.personId);
  await withTransaction(db, async (tx) => {
    await tx
      .delete(phoneVerificationRequests)
      .where(
        and(
          eq(phoneVerificationRequests.personId, input.personId),
          isNull(phoneVerificationRequests.consumedAt),
        ),
      );
  });
}

export interface PhoneState {
  /** The account's verified number (E.164), or null. */
  phone: string | null;
  /** False = auth-only (D-014's one-verb row). Meaningful only with a phone. */
  contactUse: boolean;
  /** The in-flight verification the UI's code stage renders, or null. */
  pending: { phone: string; expiresAt: Date; resendsRemaining: number } | null;
}

/**
 * The settings loader's one read: account columns plus the active request.
 * An expired-but-unpurged request still surfaces as pending — the code
 * stage is where expiry recovery (resend / start over) lives.
 */
export async function getPhoneState(db: AnyDb, personId: string): Promise<PhoneState> {
  assertPersonId(personId);
  const [person] = await db
    .select({ phone: persons.phone, contactUse: persons.phoneContactUse })
    .from(persons)
    .where(eq(persons.id, personId))
    .limit(1);
  if (person === undefined) {
    throw new RangeError(`person ${personId} does not exist`);
  }
  const [request] = await db
    .select({
      phone: phoneVerificationRequests.phone,
      expiresAt: phoneVerificationRequests.expiresAt,
      resendCount: phoneVerificationRequests.resendCount,
    })
    .from(phoneVerificationRequests)
    .where(
      and(
        eq(phoneVerificationRequests.personId, personId),
        isNull(phoneVerificationRequests.consumedAt),
      ),
    )
    .limit(1);
  return {
    phone: person.phone,
    contactUse: person.contactUse,
    pending:
      request === undefined
        ? null
        : {
            phone: request.phone,
            expiresAt: request.expiresAt,
            resendsRemaining: Math.max(0, PHONE_VERIFICATION_MAX_RESENDS - request.resendCount),
          },
  };
}

/**
 * The daily `phone:verification_purge` cron's choke function: DELETE
 * expired-unconsumed rows {@link PHONE_VERIFICATION_EXPIRED_RETENTION_MS}
 * past their expiry and consumed rows
 * {@link PHONE_VERIFICATION_CONSUMED_RETENTION_MS} past consumption. The
 * rows are mutable, time-limited pre-verification PII — NOT capture — so
 * DELETE is the correct verb (the org_signup_requests / ADR-0114 posture).
 * Live pending rows are untouched.
 */
export async function purgeExpiredPhoneVerifications(
  db: AnyDb,
  options: { now?: Date } = {},
): Promise<{ expiredDeleted: number; consumedDeleted: number }> {
  const now = options.now ?? new Date();
  return await withTransaction(db, async (tx) => {
    const expired = await tx
      .delete(phoneVerificationRequests)
      .where(
        and(
          isNull(phoneVerificationRequests.consumedAt),
          lt(
            phoneVerificationRequests.expiresAt,
            new Date(now.getTime() - PHONE_VERIFICATION_EXPIRED_RETENTION_MS),
          ),
        ),
      )
      .returning({ id: phoneVerificationRequests.id });
    const consumed = await tx
      .delete(phoneVerificationRequests)
      .where(
        and(
          isNotNull(phoneVerificationRequests.consumedAt),
          lt(
            phoneVerificationRequests.consumedAt,
            new Date(now.getTime() - PHONE_VERIFICATION_CONSUMED_RETENTION_MS),
          ),
        ),
      )
      .returning({ id: phoneVerificationRequests.id });
    return { expiredDeleted: expired.length, consumedDeleted: consumed.length };
  });
}

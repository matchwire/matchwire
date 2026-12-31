import { accountAfterCommitSlot, runAfterCommitHooks, hasExtension } from "@matchwire/edition";
import { createHash, randomBytes } from "node:crypto";
import { orgSignupRequestInputSchema } from "@matchwire/schema";
import { and, eq, isNotNull, isNull, lt, sql } from "drizzle-orm";
import { announceOrgSignupIssuance } from "./notifications";
import { type CreatedOrganization, createOrganization, StaffEmailTakenError } from "./org";
import { holdPersonRowByEmail } from "./person-anchor";
import { orgSignupRequests, staffAuthUsers } from "./schema";
import {
  type AnyDb,
  type OuterDb,
  type Transaction,
  withTransaction,
  writeTime,
} from "./transaction";

/**
 * Self-serve org signup (ADR-0120): the ONE writer of
 * `org_signup_requests` — the verification-pending ledger between the
 * `/org/signup` application and the emailed completion step. Verification
 * strictly precedes persistence: no organization, person, membership, or
 * staff row exists until {@link completeOrgSignup} consumes the token and
 * issues everything through the `createOrganization` choke (org.ts) in the
 * SAME transaction — module-split write ownership: this module writes the
 * ledger, org.ts writes the issued rows. Tokens are handed out once in
 * plaintext and stored sha256-only (the Bearer key posture).
 */

/** 24h — long enough for a slow inbox, short enough for transient PII. */
export const ORG_SIGNUP_TTL_MS = 24 * 60 * 60 * 1000;

/** 256 bits of entropy in the mailed token. */
const ORG_SIGNUP_TOKEN_BYTES = 32;

/** Expired-unconsumed rows are purged this long AFTER their expiry. */
export const ORG_SIGNUP_EXPIRED_RETENTION_MS = 24 * 60 * 60 * 1000;

/** Consumed rows are purged this long after consumption (forensic grace). */
export const ORG_SIGNUP_CONSUMED_RETENTION_MS = 7 * 24 * 60 * 60 * 1000;

/**
 * ONE stable refusal for unknown / expired / consumed tokens — and for a
 * staff account appearing for the email between application and completion.
 * The completion URL is an unauthenticated surface, so the refusal must not
 * be an existence oracle over emails or application state (the
 * `StaffInvitationInvalidError` posture).
 */
export class OrgSignupInvalidTokenError extends Error {
  override name = "OrgSignupInvalidTokenError";
  constructor() {
    super("This verification link is invalid.");
  }
}

/**
 * Application-time refusal: the email already holds a staff account
 * (service-global — `staff_auth_users.email` is unique across organizations).
 * The web tier renders "this email has an account — sign in" (PRD journey
 * 2); no ledger row is written.
 */
export class OrgSignupEmailInUseError extends Error {
  override name = "OrgSignupEmailInUseError";
  constructor() {
    super("this email already has a staff account — sign in instead");
  }
}

export function hashOrgSignupToken(token: string): string {
  return createHash("sha256").update(token).digest("hex");
}

const applicationTime = sql<string>`to_char(${orgSignupRequests.updatedAt} AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"')`;

export interface CreatedOrgSignupRequest {
  appliedAt: string;
  requestId: string;
  /** Plaintext token — appears once, inside the verification mail URL. */
  token: string;
  email: string;
  companyName: string;
  expiresAt: Date;
}

/**
 * Write (or replace) the pending application, commit, and only then hand the
 * plaintext token to `deliver`: while the mail is on its way this function
 * holds no transaction and no connection, so `db` is an {@link OuterDb} — a
 * transaction-typed handle is refused at compile time and the send cannot
 * ride inside a caller's open transaction. A re-submission for the same
 * email replaces the pending row in place — old token dead, new token live,
 * active rows ≤ 1 by the partial unique index (race-safe via `ON CONFLICT …
 * WHERE consumed_at IS NULL`).
 *
 * A failed delivery (the self-hosted SMTP-misconfiguration case) takes this
 * call's own write back, so the form error is retryable and no unreachable
 * pending row squats on the email (spec OQ4): the row is deleted when none
 * was pending before, and otherwise put back as it was — the link that was
 * mailed earlier works again. The undo is one statement that matches the
 * row only while it still carries THIS call's token and is unconsumed; a row
 * a later call rewrote is left alone. When the undo itself fails the caller
 * still receives `deliver`'s error; the warning names this function and the
 * row and nothing a person supplied, and applying again replaces the row.
 *
 * That holds for one call at a time. No lock is held across the send, so
 * two overlapping applications for one email each undo against what they
 * read: when both deliveries fail, the earlier call's write can be what the
 * later undo puts back, and a first application that overlaps another can
 * read "none before" and delete. The form error shows either way, and applying
 * again replaces whatever is left.
 */
export async function createOrgSignupRequest(
  db: OuterDb,
  input: { companyName: string; founderName: string; email: string; locale: string },
  deliver: (
    mail: Pick<CreatedOrgSignupRequest, "token" | "email" | "requestId" | "appliedAt">,
  ) => Promise<void>,
): Promise<CreatedOrgSignupRequest> {
  const { companyName, founderName, email, locale } = orgSignupRequestInputSchema.parse(input);
  const token = randomBytes(ORG_SIGNUP_TOKEN_BYTES).toString("base64url");
  const tokenHash = hashOrgSignupToken(token);
  const expiresAt = new Date(Date.now() + ORG_SIGNUP_TTL_MS);
  const written = await withTransaction(db, async (tx) => {
    const [existingStaff] = await tx
      .select({ id: staffAuthUsers.id })
      .from(staffAuthUsers)
      .where(eq(staffAuthUsers.email, email))
      .limit(1);
    if (existingStaff !== undefined) throw new OrgSignupEmailInUseError();
    // What a failed delivery puts back. The lock keeps the row as read until
    // this transaction's own write lands on it.
    const [previous] = await tx
      .select({
        companyName: orgSignupRequests.companyName,
        founderName: orgSignupRequests.founderName,
        locale: orgSignupRequests.locale,
        tokenHash: orgSignupRequests.tokenHash,
        expiresAt: orgSignupRequests.expiresAt,
        updatedAt: applicationTime,
      })
      .from(orgSignupRequests)
      .where(and(eq(orgSignupRequests.email, email), isNull(orgSignupRequests.consumedAt)))
      .for("update")
      .limit(1);
    const [row] = await tx
      .insert(orgSignupRequests)
      .values({ companyName, founderName, email, locale, tokenHash, expiresAt })
      .onConflictDoUpdate({
        target: orgSignupRequests.email,
        targetWhere: sql`${orgSignupRequests.consumedAt} IS NULL`,
        set: { companyName, founderName, locale, tokenHash, expiresAt, updatedAt: sql`now()` },
      })
      .returning({ id: orgSignupRequests.id, appliedAt: applicationTime });
    if (row === undefined) throw new Error("org signup request insert returned no row");
    return { requestId: row.id, appliedAt: row.appliedAt, previous };
  });
  try {
    await deliver({ token, email, requestId: written.requestId, appliedAt: written.appliedAt });
  } catch (error) {
    const stillOwn = and(
      eq(orgSignupRequests.id, written.requestId),
      eq(orgSignupRequests.tokenHash, tokenHash),
      isNull(orgSignupRequests.consumedAt),
    );
    try {
      if (written.previous === undefined) {
        await db.delete(orgSignupRequests).where(stillOwn);
      } else {
        await db
          .update(orgSignupRequests)
          // Undo the failed replacement. The restored link belongs to the
          // original revision, including its database-clock microseconds.
          .set({ ...written.previous, updatedAt: sql`${written.previous.updatedAt}::timestamptz` })
          .where(stillOwn);
      }
    } catch {
      console.warn(
        "createOrgSignupRequest: the request written before a failed delivery was not restored",
        { requestId: written.requestId },
      );
    }
    throw error;
  }
  return {
    requestId: written.requestId,
    appliedAt: written.appliedAt,
    token,
    email,
    companyName,
    expiresAt,
  };
}

/**
 * Read-only lookup for the completion page's GET: the company name and
 * email to show above the password form. Idempotent by construction — a
 * mail scanner prefetching the URL consumes nothing; only the POST
 * ({@link completeOrgSignup}) consumes. `null` for unknown / expired /
 * consumed alike (the route renders the one stable refusal).
 */
export async function peekOrgSignupRequest(
  db: AnyDb,
  input: { token: string },
): Promise<{ companyName: string; email: string } | null> {
  const tokenHash = hashOrgSignupToken(input.token);
  const [row] = await db
    .select({
      companyName: orgSignupRequests.companyName,
      email: orgSignupRequests.email,
      expiresAt: orgSignupRequests.expiresAt,
      consumedAt: orgSignupRequests.consumedAt,
    })
    .from(orgSignupRequests)
    .where(eq(orgSignupRequests.tokenHash, tokenHash))
    .limit(1);
  if (row === undefined || row.consumedAt !== null || row.expiresAt.getTime() < Date.now()) {
    return null;
  }
  return { companyName: row.companyName, email: row.email };
}

export interface CompletedOrgSignup extends CreatedOrganization {
  email: string;
  companyName: string;
}

/**
 * Consume the token and issue the organization in ONE transaction
 * (ADR-0120's letter): row lock (`FOR UPDATE` — two parallel completions
 * of one token serialize, the loser refuses on `consumed_at`), consume,
 * then the `createOrganization` choke issues organizations + person
 * (find-or-create — an existing candidate person is the shared ADR-0098
 * anchor) + admin membership + staff auth user + credential account. A
 * staff account that appeared for the email since the application
 * (invitation acceptance, another signup) aborts the WHOLE transaction —
 * token unconsumed, zero issued residue — behind the same stable refusal.
 *
 * Ahead of the row lock the transaction takes the row of the person holding
 * the application's address, when there is one: that person's erasure takes
 * their row before anything else and reaches the application in its sweep,
 * and the admin seat issued here is theirs. A completion that waited out
 * the erasure finds no application and is the stable refusal.
 *
 * `passwordHash` is a better-auth-compatible scrypt hash the web tier
 * produced (`ctx.password.hash`); this module never sees the plaintext.
 *
 * Once that transaction has committed, the issuance is announced to the
 * edition's after-commit hooks (`orgSignupAfterIssuanceSlot`) with the
 * organization's id alone — what the edition does for a new organization
 * lives behind that seam, never here. `db` is an {@link OuterDb}: a
 * transaction-typed handle is refused at compile time, so the announcement
 * cannot ride inside a caller's open transaction. A refusal above issues
 * nothing and announces nothing.
 */
export async function completeOrgSignup(
  db: OuterDb,
  input: { token: string; passwordHash: string; operation?: object },
): Promise<CompletedOrgSignup> {
  const { completed, writtenAt, requestId, appliedAt } = await issueOrgSignup(db, input);
  if (!("rollback" in db) && hasExtension(accountAfterCommitSlot)) {
    void runAfterCommitHooks(
      accountAfterCommitSlot,
      Object.freeze({
        event: "organization_created" as const,
        realm: "staff" as const,
        personId: completed.personId,
        accountId: completed.staffUserId,
        organizationId: completed.organizationId,
        requestId,
        appliedAt,
        writtenAt,
        operation: input.operation ?? null,
      }),
      () => console.error("Account after-commit hook failed"),
    );
  }
  await announceOrgSignupIssuance("completeOrgSignup", {
    organizationId: completed.organizationId,
  });
  return completed;
}

async function issueOrgSignup(db: AnyDb, input: { token: string; passwordHash: string }) {
  const tokenHash = hashOrgSignupToken(input.token);
  return await withTransaction(db, async (tx) => {
    // The applicant's row, when they have one, before the application's.
    // Read without a lock, the address is still the row's: applying again
    // rewrites the token of the same address's row.
    const [applied] = await tx
      .select({ email: orgSignupRequests.email })
      .from(orgSignupRequests)
      .where(eq(orgSignupRequests.tokenHash, tokenHash))
      .limit(1);
    if (applied !== undefined) await holdPersonRowByEmail(tx, applied.email);
    const [pending] = await tx
      .select({
        row: orgSignupRequests,
        appliedAt: applicationTime,
      })
      .from(orgSignupRequests)
      .where(eq(orgSignupRequests.tokenHash, tokenHash))
      .for("update")
      .limit(1);
    if (
      !pending ||
      pending.row.consumedAt !== null ||
      pending.row.expiresAt.getTime() < Date.now()
    ) {
      throw new OrgSignupInvalidTokenError();
    }
    const { row, appliedAt } = pending;
    const [stamp] = await tx
      .update(orgSignupRequests)
      .set({ consumedAt: new Date(), updatedAt: sql`now()` })
      .where(eq(orgSignupRequests.id, row.id))
      .returning({ writtenAt: writeTime });
    if (!stamp) throw new OrgSignupInvalidTokenError();
    try {
      const created = await createOrganization(tx, {
        name: row.companyName,
        founderName: row.founderName,
        email: row.email,
        passwordHash: input.passwordHash,
      });
      return {
        completed: { ...created, email: row.email, companyName: row.companyName },
        writtenAt: stamp.writtenAt,
        requestId: row.id,
        appliedAt,
      };
    } catch (error) {
      // The one stable refusal — never an email-existence oracle. The
      // rethrow rolls back the whole transaction, consumption included.
      if (error instanceof StaffEmailTakenError) throw new OrgSignupInvalidTokenError();
      throw error;
    }
  });
}

/**
 * The daily `org:signup_purge` cron's choke function: DELETE
 * expired-unconsumed rows {@link ORG_SIGNUP_EXPIRED_RETENTION_MS} past
 * their expiry and consumed rows {@link ORG_SIGNUP_CONSUMED_RETENTION_MS}
 * past consumption. The ledger is mutable, time-limited pre-account PII —
 * NOT capture — so DELETE is the correct verb (ADR-0114's DETACH-never-
 * DELETE rule governs capture tables and does not apply; see the spec's
 * Design notes). Live pending rows are untouched.
 */
export async function purgeExpiredOrgSignups(
  db: AnyDb,
  options: { now?: Date } = {},
): Promise<{ expiredDeleted: number; consumedDeleted: number }> {
  const now = options.now ?? new Date();
  return await withTransaction(db, async (tx) => {
    const expired = await tx
      .delete(orgSignupRequests)
      .where(
        and(
          isNull(orgSignupRequests.consumedAt),
          lt(
            orgSignupRequests.expiresAt,
            new Date(now.getTime() - ORG_SIGNUP_EXPIRED_RETENTION_MS),
          ),
        ),
      )
      .returning({ id: orgSignupRequests.id });
    const consumed = await tx
      .delete(orgSignupRequests)
      .where(
        and(
          isNotNull(orgSignupRequests.consumedAt),
          lt(
            orgSignupRequests.consumedAt,
            new Date(now.getTime() - ORG_SIGNUP_CONSUMED_RETENTION_MS),
          ),
        ),
      )
      .returning({ id: orgSignupRequests.id });
    return { expiredDeleted: expired.length, consumedDeleted: consumed.length };
  });
}

/**
 * Erasure sweep edge (`erased_in_sweep`): rows addressed to an erased
 * person's email are deleted by `deletePerson`, which calls this — the
 * write stays inside the owning module. Case-insensitive on both sides:
 * every write path normalizes, but a legacy or unexpected row must not
 * leave the email behind (the `org_staff_invitations` sweep posture).
 */
export async function deleteOrgSignupRequestsByEmail(
  db: AnyDb | Transaction,
  email: string,
): Promise<void> {
  await withTransaction(db, async (tx) => {
    await tx
      .delete(orgSignupRequests)
      .where(sql`lower(${orgSignupRequests.email}) = lower(${email})`);
  });
}

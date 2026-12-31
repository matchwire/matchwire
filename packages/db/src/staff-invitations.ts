import { createHash, randomBytes } from "node:crypto";
import {
  CANDIDATE_PROFILE_VERSION,
  createStaffInvitationInputSchema,
  type DisclosureContext,
  type OrgMemberRole,
  orgMemberRoleSchema,
  type SupportedLocale,
  UUID_PATTERN,
} from "@matchwire/schema";
import { and, desc, eq, gt, isNull, type SQL, sql } from "drizzle-orm";
import { z } from "zod";
import { escapeLikePattern } from "./like-pattern";
import { mintStaffCredentialAccount, OrgMemberNotFoundError, StaffEmailTakenError } from "./org";
import { findOrCreatePersonByEmail, holdPersonRowByEmail } from "./person-anchor";
import { isUniqueViolation } from "./pg-errors";
import {
  organizations,
  orgMemberships,
  orgStaffInvitations,
  persons,
  staffAuthUsers,
} from "./schema";
import type { StaffInvitationSealer } from "./staff-invitation-seal";
import { accountAfterCommitSlot, hasExtension, runAfterCommitHooks } from "@matchwire/edition";
import { type AnyDb, type Transaction, withTransaction, writeTime } from "./transaction";

/**
 * Staff-account invitations (ADR-0098) are one entrance to the company-staff
 * auth realm, beside JIT provisioning through a organization's verified IdP
 * (`staff-sso.ts`), self-serve sign-up and `bootstrap-admin`. This module is
 * the choke point of `org_staff_invitations`; an erasure (`deletePerson`)
 * deletes rows of it too. The token is stored as
 * its sha256 (what acceptance matches) AND sealed beside it (ADR-0245): the
 * caller may hand a {@link StaffInvitationSealer}, and while the invitation
 * is pending and unexpired {@link readStaffInvitationUrlToken} opens the seal
 * so the admin copies the SAME URL again; acceptance clears the seal.
 */

/** 7 days — a hiring-team onboarding window, not a standing credential. */
export const STAFF_INVITATION_TTL_MS = 7 * 24 * 60 * 60 * 1000;

/** 256 bits of entropy in the invitation URL token. */
const STAFF_INVITATION_TOKEN_BYTES = 32;

/**
 * ONE stable refusal for unknown / expired / already-used tokens — an
 * invitation URL is an unauthenticated surface, so the error must not be an
 * existence oracle over emails or invitation state.
 */
export class StaffInvitationInvalidError extends Error {
  override name = "StaffInvitationInvalidError";
  constructor() {
    super("This invitation link is invalid.");
  }
}

/** Admin-facing refusal: the invitee already holds a staff account here. */
export class AlreadyStaffAccountError extends Error {
  override name = "AlreadyStaffAccountError";
  constructor() {
    super("this email already has a staff account in the organization");
  }
}

/**
 * Admin-facing refusal: a PENDING invitation (`accepted_at IS NULL`, expired
 * ones included — the invites tab lists and resend revives them) already
 * addresses this email in the organization. Names the standing row so the
 * caller can point at it (resend from its row menu, or replace it with
 * another role) instead of minting a second live URL.
 */
export class PendingStaffInvitationError extends Error {
  override name = "PendingStaffInvitationError";
  constructor(
    readonly invitationId: string,
    readonly role: OrgMemberRole,
  ) {
    super("a pending invitation already addresses this email in the organization");
  }
}

/** The index {@link createStaffInvitation} leans on for the check-then-insert race. */
const PENDING_EMAIL_UNIQUE = "org_staff_invitations_pending_email_unique";

/** One email = one staff login, service-wide: the constraint an acceptance can still lose to. */
const STAFF_EMAIL_UNIQUE = "staff_auth_users_email_unique";

/**
 * The organization of the staff login this email holds, in ANY organization,
 * or `undefined`. `staff_auth_users.email` is unique across the service, so
 * there is at most one row to find.
 */
async function findStaffLoginOrganization(db: AnyDb, email: string): Promise<string | undefined> {
  const [row] = await db
    .select({ organizationId: staffAuthUsers.organizationId })
    .from(staffAuthUsers)
    .where(eq(staffAuthUsers.email, email))
    .limit(1);
  return row?.organizationId;
}

/**
 * The check the three verbs that put an invitation URL in front of an invitee
 * share (create, replace, resend): an email that already signs in cannot
 * accept, so the admin is told now. A login in this organization is
 * {@link AlreadyStaffAccountError}; one in another organization is
 * {@link StaffEmailTakenError} — the admin will not find that person on their
 * own roster, so the two are told apart.
 */
async function refuseEmailWithStaffLogin(
  db: AnyDb,
  organizationId: string,
  email: string,
): Promise<void> {
  const holder = await findStaffLoginOrganization(db, email);
  if (holder === undefined) return;
  throw holder === organizationId ? new AlreadyStaffAccountError() : new StaffEmailTakenError();
}

async function findPendingStaffInvitation(
  db: AnyDb,
  organizationId: string,
  email: string,
): Promise<{ id: string; role: OrgMemberRole } | undefined> {
  const [row] = await db
    .select({ id: orgStaffInvitations.id, role: orgStaffInvitations.role })
    .from(orgStaffInvitations)
    .where(
      and(
        eq(orgStaffInvitations.organizationId, organizationId),
        eq(orgStaffInvitations.email, email),
        isNull(orgStaffInvitations.acceptedAt),
      ),
    )
    .limit(1);
  return row;
}

/**
 * The write every entrance shares (`createStaffInvitation`, and the replace
 * verb that first deletes the row it replaces): refuse an email that already
 * holds a staff account (here or in another organization), refuse one with a
 * PENDING invitation, then INSERT.
 * Runs inside the caller's transaction; a unique violation on the pending
 * index aborts that transaction, so the caller translates it OUTSIDE.
 */
async function insertStaffInvitation(
  tx: AnyDb,
  organizationId: string,
  input: {
    email: string;
    role: OrgMemberRole;
    token: string;
    expiresAt: Date;
    invitedByPersonId: string;
  } & StaffInvitationSealInput,
): Promise<CreatedStaffInvitation> {
  await refuseEmailWithStaffLogin(tx, organizationId, input.email);
  const pending = await findPendingStaffInvitation(tx, organizationId, input.email);
  if (pending !== undefined) throw new PendingStaffInvitationError(pending.id, pending.role);
  const [row] = await tx
    .insert(orgStaffInvitations)
    .values({
      organizationId,
      email: input.email,
      role: input.role,
      tokenHash: hashInvitationToken(input.token),
      tokenSealed: input.sealer?.seal(input.token) ?? null,
      invitedByPersonId: input.invitedByPersonId,
      expiresAt: input.expiresAt,
    })
    .returning({ id: orgStaffInvitations.id });
  if (row === undefined) throw new Error("invitation insert returned no row");
  return {
    invitationId: row.id,
    token: input.token,
    email: input.email,
    role: input.role,
    expiresAt: input.expiresAt,
  };
}

/**
 * A pending-index violation that slipped past the in-transaction check (two
 * admins inviting one address at once) is the SAME refusal as the check's:
 * re-read the row that won (outside the aborted transaction) and name it.
 * The row gone again by the time of the re-read (accepted or revoked in the
 * gap) leaves the original error standing — nothing to name.
 */
async function pendingRefusalFromRace(
  db: AnyDb,
  organizationId: string,
  email: string,
  error: unknown,
): Promise<never> {
  if (isUniqueViolation(error, PENDING_EMAIL_UNIQUE)) {
    const pending = await findPendingStaffInvitation(db, organizationId, email);
    if (pending !== undefined) throw new PendingStaffInvitationError(pending.id, pending.role);
  }
  throw error;
}

export function hashInvitationToken(token: string): string {
  return createHash("sha256").update(token).digest("hex");
}

export interface CreatedStaffInvitation {
  invitationId: string;
  /** Plaintext token — the URL's secret part (mailed, and copyable again while the seal is readable). */
  token: string;
  email: string;
  role: OrgMemberRole;
  expiresAt: Date;
}

/** The seal the write chokes take: absent = the row is written NOT copyable (`token_sealed` NULL). */
export interface StaffInvitationSealInput {
  sealer?: StaffInvitationSealer;
}

/**
 * Create an invitation (admin gate is the caller's job — the web tier holds
 * the org-admin check). Refuses when the email already has a staff account
 * in the organization ({@link AlreadyStaffAccountError}) or in another one
 * ({@link StaffEmailTakenError}), then when a PENDING
 * invitation already addresses it ({@link PendingStaffInvitationError} —
 * one live URL per address: a second one, possibly with another role, would
 * let the one the invitee opens decide the seat; resend re-issues the standing
 * row instead). With a `sealer` the token is also stored sealed, so the admin
 * can copy the same URL later (ADR-0245).
 */
export async function createStaffInvitation(
  db: AnyDb,
  context: DisclosureContext,
  input: { email: string; role: string; invitedByPersonId: string } & StaffInvitationSealInput,
): Promise<CreatedStaffInvitation> {
  // The contract is strict: the sealer is the choke's own input, never the contract's.
  const { email, role, invitedByPersonId } = createStaffInvitationInputSchema.parse({
    email: input.email,
    role: input.role,
    invitedByPersonId: input.invitedByPersonId,
  });
  const token = randomBytes(STAFF_INVITATION_TOKEN_BYTES).toString("base64url");
  const expiresAt = new Date(Date.now() + STAFF_INVITATION_TTL_MS);
  try {
    return await withTransaction(db, (tx) =>
      insertStaffInvitation(tx, context.organizationId, {
        email,
        role,
        token,
        expiresAt,
        invitedByPersonId,
        sealer: input.sealer,
      }),
    );
  } catch (error) {
    return await pendingRefusalFromRace(db, context.organizationId, email, error);
  }
}

export interface AcceptedStaffInvitation {
  organizationId: string;
  personId: string;
  staffUserId: string;
  email: string;
  name: string;
  role: OrgMemberRole;
  personCreated: boolean;
}

/**
 * Accept an invitation token, whole, in ONE transaction: person resolution
 * (find the same-email person or create through `createCandidateProfile`, the
 * exact sign-in path), membership grant (existing membership wins —
 * `onConflictDoNothing`, an invitation never silently changes a role),
 * consumption (`accepted_at`) and the staff login with its credential account
 * (`mintStaffCredentialAccount`, which holds the roster row against removal).
 * Anything that throws on the way — the caller's password refusal included —
 * leaves nothing written and the token as it was, so the invitee submits the
 * same link again.
 *
 * An invitation is single-use: once `accepted_at` is set the token is the
 * one stable refusal for good, whether or not the login it issued still
 * exists. A person removed from the organization comes back through a new
 * invitation, never through the link they already used.
 *
 * `passwordHash` is called once, inside the transaction, with the resolved
 * person and right before the login is written. It returns the better-auth
 * scrypt hash to store (this module never depends on the auth library), and
 * it is where the caller refuses a password by throwing. Whatever it reads,
 * it reads through the transaction it is handed: the acceptance holds one
 * connection, and submissions of one link arriving together each hold one
 * more while they queue on the invitation row, so a second connection asked
 * of the pool here may never come.
 *
 * A roster row that stood before the acceptance (a directory-provisioned
 * seat) and is gone by the time the login is written is the same stable
 * refusal: the login is not written for a person the organization just
 * removed, and the invitation stays unused.
 *
 * The invitee has no session: the token itself selects the organization, like
 * API credential resolution.
 *
 * The transaction takes the invitee's own row first, then the invitation's:
 * a person's erasure takes the person's row before anything else and reaches
 * the invitations addressed to them in its sweep, so an acceptance that held
 * the invitation while its new seat waited on the person would close a
 * circle with it. An acceptance that waited out the erasure finds no
 * invitation and is the stable refusal.
 *
 * `locale` seeds `persons.locale` ONLY for a person this acceptance creates
 * (ADR-0164: the recipient locale is initialized at person creation, and
 * notification mail later reads the column with no request to fall back on).
 * An existing same-email person keeps the language they already chose.
 */
export async function acceptStaffInvitation(
  db: AnyDb,
  input: {
    token: string;
    name: string;
    locale?: SupportedLocale;
    operation?: object;
    passwordHash: (personId: string, tx: Transaction) => Promise<string>;
  },
): Promise<AcceptedStaffInvitation> {
  const tokenHash = hashInvitationToken(input.token);
  const [invitation] = await db
    .select()
    .from(orgStaffInvitations)
    .where(eq(orgStaffInvitations.tokenHash, tokenHash))
    .limit(1);
  if (invitation === undefined || invitation.expiresAt.getTime() < Date.now()) {
    throw new StaffInvitationInvalidError();
  }
  const { accepted, writtenAt } = await withTransaction(db, async (tx) => {
    // The invitee's row, when they have one, before the invitation's. The
    // address read above is the row's for good: a resend keeps it and a
    // change of role writes a new row.
    await holdPersonRowByEmail(tx, invitation.email);
    // Row lock: two parallel accepts of one token serialize here.
    const [locked] = await tx
      .select({
        id: orgStaffInvitations.id,
        acceptedAt: orgStaffInvitations.acceptedAt,
        email: orgStaffInvitations.email,
        role: orgStaffInvitations.role,
      })
      .from(orgStaffInvitations)
      .where(eq(orgStaffInvitations.id, invitation.id))
      .for("update")
      .limit(1);
    if (locked === undefined || locked.acceptedAt !== null) {
      throw new StaffInvitationInvalidError();
    }
    // A live staff account for this email, in any organization ⇒ the one
    // stable refusal: a pending invitation can stand beside a login that
    // arrived another way after it went out (the organization's IdP, the
    // operator CLI, or another organization's invitation accepted first).
    if ((await findStaffLoginOrganization(tx, locked.email)) !== undefined) {
      throw new StaffInvitationInvalidError();
    }

    const name = input.name.trim() === "" ? locked.email : input.name.trim();
    const person = await findOrCreatePersonByEmail(tx, locked.email, {
      resume: { schemaVersion: CANDIDATE_PROFILE_VERSION, basics: { name } },
      ...(input.locale === undefined ? {} : { locale: input.locale }),
    });
    const personId = person.personId;
    const personName = person.created ? name : person.name;
    const personCreated = person.created;

    await tx
      .insert(orgMemberships)
      .values({ organizationId: invitation.organizationId, personId, role: locked.role })
      .onConflictDoNothing();

    // Consumed: the seal goes with it — an accepted row keeps no secret.
    const [stamp] = await tx
      .update(orgStaffInvitations)
      .set({ acceptedAt: new Date(), tokenSealed: null, updatedAt: sql`now()` })
      .where(eq(orgStaffInvitations.id, locked.id))
      .returning({ writtenAt: writeTime });
    if (!stamp) throw new StaffInvitationInvalidError();

    const passwordHash = await input.passwordHash(personId, tx);
    const minted = await mintStaffCredentialAccount(tx, {
      organizationId: invitation.organizationId,
      personId,
      name: personName,
      email: locked.email,
      passwordHash,
    }).catch((error: unknown) => {
      // The roster row was removed while this acceptance ran.
      if (error instanceof OrgMemberNotFoundError) throw new StaffInvitationInvalidError();
      // A login for this email was written since the check above, in whichever organization.
      if (isUniqueViolation(error, STAFF_EMAIL_UNIQUE)) throw new StaffInvitationInvalidError();
      throw error;
    });
    // A login that appeared for this email since the check above.
    if (!minted.created) throw new StaffInvitationInvalidError();

    return {
      writtenAt: stamp.writtenAt,
      accepted: {
        organizationId: invitation.organizationId,
        personId,
        staffUserId: minted.staffUserId,
        email: locked.email,
        name: personName,
        role: locked.role,
        personCreated,
      },
    };
  });
  if (!("rollback" in db) && hasExtension(accountAfterCommitSlot)) {
    void runAfterCommitHooks(
      accountAfterCommitSlot,
      Object.freeze({
        event: "staff_invited" as const,
        realm: "staff" as const,
        accountId: accepted.staffUserId,
        personId: accepted.personId,
        writtenAt,
        operation: input.operation ?? null,
      }),
      () => console.error("Account after-commit hook failed"),
    );
  }
  return accepted;
}

/** What the acceptance page shows above its form: the seat the token opens. */
export interface PeekedStaffInvitation {
  organizationName: string;
  email: string;
  role: OrgMemberRole;
}

/**
 * Read-only lookup for the acceptance page's GET: the organization, role and
 * invited address to show above the name/password form. Idempotent by
 * construction — a mail scanner prefetching the URL consumes nothing; only
 * {@link acceptStaffInvitation} consumes. `null` is exactly the set the
 * acceptance refuses: no row, expired, already accepted, or a live staff
 * account for the same email in any organization.
 * The seal is never read: an accepted row keeps none, and a peek needs none.
 */
export async function peekStaffInvitation(
  db: AnyDb,
  input: { token: string },
): Promise<PeekedStaffInvitation | null> {
  const tokenHash = hashInvitationToken(input.token);
  const [row] = await db
    .select({
      organizationName: organizations.name,
      email: orgStaffInvitations.email,
      role: orgStaffInvitations.role,
      expiresAt: orgStaffInvitations.expiresAt,
      acceptedAt: orgStaffInvitations.acceptedAt,
    })
    .from(orgStaffInvitations)
    .innerJoin(organizations, eq(organizations.id, orgStaffInvitations.organizationId))
    .where(eq(orgStaffInvitations.tokenHash, tokenHash))
    .limit(1);
  if (row === undefined || row.acceptedAt !== null || row.expiresAt.getTime() < Date.now()) {
    return null;
  }
  if ((await findStaffLoginOrganization(db, row.email)) !== undefined) return null;
  return { organizationName: row.organizationName, email: row.email, role: row.role };
}

/**
 * Admin-facing refusal for resend/revoke: the id names no PENDING
 * invitation in the caller's organization — missing, cross-organization,
 * and already-accepted are indistinguishable (the `getOrgMembership`
 * no-oracle posture, though this surface is admin-gated anyway).
 */
export class StaffInvitationNotPendingError extends Error {
  override name = "StaffInvitationNotPendingError";
  constructor() {
    super("no pending invitation with that id in this organization");
  }
}

/** {@link createStaffInvitationsBulk} refuses more entries than this per call. */
export const STAFF_INVITATION_BULK_MAX = 50;

/**
 * Re-issue a PENDING invitation in place: new token, fresh 7-day TTL, same
 * row — re-sending is a deliberate re-issue, distinct from copying the
 * standing URL ({@link readStaffInvitationUrlToken}). The old URL falls to
 * the standing stable refusal ({@link StaffInvitationInvalidError}) because
 * its hash no longer matches anything, and the seal is replaced by the new
 * token's (or cleared when no sealer is handed in). An accepted invitation
 * refuses — there is nothing to re-send. So does one whose address has come
 * to hold a staff login since it went out, with the same two refusals as
 * {@link createStaffInvitation} and the row left as it was: a new URL for it
 * would only open the stable refusal.
 */
export async function resendStaffInvitation(
  db: AnyDb,
  context: DisclosureContext,
  input: { invitationId: string } & StaffInvitationSealInput,
): Promise<CreatedStaffInvitation> {
  if (!UUID_PATTERN.test(input.invitationId)) throw new StaffInvitationNotPendingError();
  const token = randomBytes(STAFF_INVITATION_TOKEN_BYTES).toString("base64url");
  const expiresAt = new Date(Date.now() + STAFF_INVITATION_TTL_MS);
  return await withTransaction(db, async (tx) => {
    const [locked] = await tx
      .select({ email: orgStaffInvitations.email, role: orgStaffInvitations.role })
      .from(orgStaffInvitations)
      .where(
        and(
          eq(orgStaffInvitations.id, input.invitationId),
          eq(orgStaffInvitations.organizationId, context.organizationId),
          isNull(orgStaffInvitations.acceptedAt),
        ),
      )
      .for("update")
      .limit(1);
    if (locked === undefined) throw new StaffInvitationNotPendingError();
    await refuseEmailWithStaffLogin(tx, context.organizationId, locked.email);
    await tx
      .update(orgStaffInvitations)
      .set({
        tokenHash: hashInvitationToken(token),
        tokenSealed: input.sealer?.seal(token) ?? null,
        expiresAt,
        updatedAt: sql`now()`,
      })
      .where(eq(orgStaffInvitations.id, input.invitationId));
    return {
      invitationId: input.invitationId,
      token,
      email: locked.email,
      role: locked.role,
      expiresAt,
    };
  });
}

/**
 * Admin-facing refusal for the URL copy: the row is pending and in date but
 * its seal cannot be read — written without a sealer (before the seal
 * existed), or sealed under a root secret since rotated. The one answer is
 * re-sending, which writes a fresh seal.
 */
export class StaffInvitationUrlUnavailableError extends Error {
  override name = "StaffInvitationUrlUnavailableError";
  constructor() {
    super("the invitation's URL token cannot be read from its seal — re-send the invitation");
  }
}

export interface StaffInvitationUrlToken {
  /** The invitation URL's secret part — the SAME token the row was issued with. */
  token: string;
  email: string;
  expiresAt: Date;
}

/**
 * Read a PENDING, unexpired invitation's URL token back out of its seal
 * (ADR-0245) — the admin's "copy invitation URL", which hands out the same
 * URL every time within the invitation's validity instead of re-issuing.
 * Missing, cross-organization, accepted AND expired ids are one
 * {@link StaffInvitationNotPendingError} (an expired row is listed and
 * revivable by resend, but its URL is not something to copy); a readable row
 * whose seal is NULL or does not open is
 * {@link StaffInvitationUrlUnavailableError}. Nothing is written.
 */
export async function readStaffInvitationUrlToken(
  db: AnyDb,
  context: DisclosureContext,
  input: { invitationId: string; sealer: StaffInvitationSealer },
): Promise<StaffInvitationUrlToken> {
  if (!UUID_PATTERN.test(input.invitationId)) throw new StaffInvitationNotPendingError();
  const [row] = await db
    .select({
      email: orgStaffInvitations.email,
      expiresAt: orgStaffInvitations.expiresAt,
      tokenSealed: orgStaffInvitations.tokenSealed,
    })
    .from(orgStaffInvitations)
    .where(
      and(
        eq(orgStaffInvitations.id, input.invitationId),
        eq(orgStaffInvitations.organizationId, context.organizationId),
        isNull(orgStaffInvitations.acceptedAt),
        gt(orgStaffInvitations.expiresAt, sql`now()`),
      ),
    )
    .limit(1);
  if (row === undefined) throw new StaffInvitationNotPendingError();
  const token = row.tokenSealed === null ? null : input.sealer.open(row.tokenSealed);
  if (token === null) throw new StaffInvitationUrlUnavailableError();
  return { token, email: row.email, expiresAt: row.expiresAt };
}

/**
 * Revoke a PENDING invitation: physical row DELETE — the schema keeps no
 * revoked state (state is `accepted_at` null/non-null only), so removing
 * the row is what makes the URL fall to the standing stable refusal
 * (its hash lookup finds nothing; no existence oracle appears). An
 * accepted invitation refuses — membership removal is the members tab's
 * verb, not this one.
 */
export async function revokeStaffInvitation(
  db: AnyDb,
  context: DisclosureContext,
  input: { invitationId: string },
): Promise<void> {
  if (!UUID_PATTERN.test(input.invitationId)) throw new StaffInvitationNotPendingError();
  await withTransaction(db, async (tx) => {
    const deleted = await tx
      .delete(orgStaffInvitations)
      .where(
        and(
          eq(orgStaffInvitations.id, input.invitationId),
          eq(orgStaffInvitations.organizationId, context.organizationId),
          isNull(orgStaffInvitations.acceptedAt),
        ),
      )
      .returning({ id: orgStaffInvitations.id });
    if (deleted.length === 0) throw new StaffInvitationNotPendingError();
  });
}

/** {@link replaceStaffInvitation}'s own inputs — the email comes from the row. */
const replaceStaffInvitationInputSchema = z.strictObject({
  role: orgMemberRoleSchema,
  invitedByPersonId: z.uuid(),
});

/**
 * Replace a PENDING invitation with one for another role: in ONE transaction
 * the row is locked by id (missing, cross-organization and accepted are the
 * one {@link StaffInvitationNotPendingError}, as for resend), DELETEd (the
 * revoke posture — the old URL falls to the standing stable refusal) and
 * re-issued through the shared insert for the same email and the new role:
 * new token, fresh 7-day TTL, a fresh seal, today's `created_at`, and the
 * operating admin as the inviter — a role change is a decision taken today,
 * not a re-send of the old one (which keeps `created_at`). The shared insert
 * re-runs the staff-account check — the address may have come to hold a
 * login, here or in another organization, since the row went out, and then
 * the old row stands untouched — and leans on the pending index for the race.
 *
 * The transaction takes the operating admin's own row first, then the
 * invitation's: that admin's erasure takes their row before anything else
 * and removes the invitations they sent with it, and the row written here
 * names them as its inviter.
 */
export async function replaceStaffInvitation(
  db: AnyDb,
  context: DisclosureContext,
  input: {
    invitationId: string;
    role: string;
    invitedByPersonId: string;
  } & StaffInvitationSealInput,
): Promise<CreatedStaffInvitation> {
  if (!UUID_PATTERN.test(input.invitationId)) throw new StaffInvitationNotPendingError();
  // The inputs that do not come from the row are judged BEFORE the row lock
  // is taken: a refused role never holds a lock.
  const { role, invitedByPersonId } = replaceStaffInvitationInputSchema.parse({
    role: input.role,
    invitedByPersonId: input.invitedByPersonId,
  });
  const token = randomBytes(STAFF_INVITATION_TOKEN_BYTES).toString("base64url");
  const expiresAt = new Date(Date.now() + STAFF_INVITATION_TTL_MS);
  let email: string | undefined;
  try {
    return await withTransaction(db, async (tx) => {
      // The operating admin's row before the invitation's.
      await tx
        .select({ id: persons.id })
        .from(persons)
        .where(eq(persons.id, invitedByPersonId))
        .for("key share");
      const [locked] = await tx
        .select({ email: orgStaffInvitations.email })
        .from(orgStaffInvitations)
        .where(
          and(
            eq(orgStaffInvitations.id, input.invitationId),
            eq(orgStaffInvitations.organizationId, context.organizationId),
            isNull(orgStaffInvitations.acceptedAt),
          ),
        )
        .for("update")
        .limit(1);
      if (locked === undefined) throw new StaffInvitationNotPendingError();
      email = locked.email;
      await tx.delete(orgStaffInvitations).where(eq(orgStaffInvitations.id, input.invitationId));
      // The stored email is already the normalized one; the row's own value is re-issued as is.
      return await insertStaffInvitation(tx, context.organizationId, {
        email: locked.email,
        role,
        token,
        expiresAt,
        invitedByPersonId,
        sealer: input.sealer,
      });
    });
  } catch (error) {
    if (email === undefined) throw error;
    return await pendingRefusalFromRace(db, context.organizationId, email, error);
  }
}

/**
 * One refused entry of {@link createStaffInvitationsBulk}, echoing the input
 * address. `invitation_pending` alone names the standing row (`pending`), so
 * the caller can offer the next move against THAT row.
 */
export type BulkInvitationFailure =
  | { email: string; reason: "staff_account_exists" | "staff_email_taken" | "invalid_entry" }
  | {
      email: string;
      reason: "invitation_pending";
      pending: { invitationId: string; role: OrgMemberRole };
    };

/**
 * Bulk creation with PARTIAL success: each entry runs the unchanged
 * {@link createStaffInvitation} choke in its own transaction, so valid
 * entries are created (and their tokens returned once) while refused ones —
 * an email already holding a staff account here or in another organization,
 * one with a pending invitation,
 * or an entry the input schema rejects — are listed with their address
 * instead of aborting the batch. The same address twice in one batch (after
 * the choke's own trim + lowercase) is folded to its FIRST line: the later
 * lines are neither created nor listed — a repeated CSV line is not a
 * refusal worth a banner row. More than {@link STAFF_INVITATION_BULK_MAX}
 * entries refuses up front (nothing written, counted BEFORE folding): one
 * submit is an onboarding batch, not an import lane.
 */
export async function createStaffInvitationsBulk(
  db: AnyDb,
  context: DisclosureContext,
  input: {
    entries: ReadonlyArray<{ email: string; role: string }>;
    invitedByPersonId: string;
  } & StaffInvitationSealInput,
): Promise<{ created: CreatedStaffInvitation[]; failures: BulkInvitationFailure[] }> {
  if (input.entries.length > STAFF_INVITATION_BULK_MAX) {
    throw new RangeError(
      `bulk invitation is bounded to ${STAFF_INVITATION_BULK_MAX} entries per call (got ${input.entries.length})`,
    );
  }
  const created: CreatedStaffInvitation[] = [];
  const failures: BulkInvitationFailure[] = [];
  const seen = new Set<string>();
  for (const entry of input.entries) {
    const key = entry.email.trim().toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    try {
      created.push(
        await createStaffInvitation(db, context, {
          email: entry.email,
          role: entry.role,
          invitedByPersonId: input.invitedByPersonId,
          sealer: input.sealer,
        }),
      );
    } catch (error) {
      if (error instanceof AlreadyStaffAccountError) {
        failures.push({ email: entry.email, reason: "staff_account_exists" });
      } else if (error instanceof StaffEmailTakenError) {
        failures.push({ email: entry.email, reason: "staff_email_taken" });
      } else if (error instanceof PendingStaffInvitationError) {
        failures.push({
          email: entry.email,
          reason: "invitation_pending",
          pending: { invitationId: error.invitationId, role: error.role },
        });
      } else if (
        error !== null &&
        typeof error === "object" &&
        (error as Error).name === "ZodError"
      ) {
        failures.push({ email: entry.email, reason: "invalid_entry" });
      } else {
        throw error;
      }
    }
  }
  return { created, failures };
}

/** One row of {@link listStaffInvitationsPage} — pending rows only, so no acceptance field. */
export interface StaffInvitationPageRow {
  invitationId: string;
  email: string;
  role: OrgMemberRole;
  /** When the invitation was issued (the issue date column). */
  createdAt: Date;
  expiresAt: Date;
  /**
   * Whether the admin can copy this row's URL (ADR-0245): a seal is stored
   * AND the row is in date. An expired row stays listed (resend revives it)
   * but offers no copy; a seal that no longer opens is only found out on
   * the copy itself.
   */
  copyable: boolean;
  /**
   * Whether the row is past `expires_at`, judged by the SAME transaction
   * clock as `copyable` so the two never disagree (a browser-clock verdict
   * could show the expired face on a row whose copy item still works).
   * An expired row stays listed: resend re-issues it in place.
   */
  expired: boolean;
}

export interface StaffInvitationsPageInput {
  /** Case-insensitive substring over the invited email; empty/absent = no filter. */
  q?: string;
  /** Exact invited-role filter; absent = every role. */
  role?: OrgMemberRole;
  /** Rows to skip — the numbered pager's `(page - 1) × limit`; absent = 0. */
  offset?: number;
  limit: number;
}

export interface StaffInvitationsPage {
  rows: StaffInvitationPageRow[];
  /** Rows matching the same `q`/`role` predicate (the pager's N), same transaction. */
  total: number;
  /** Pending total regardless of `q`/`role` (the tab label's N), same transaction. */
  pendingCount: number;
}

function isOutOfRangeLimit(input: StaffInvitationsPageInput) {
  return !Number.isInteger(input.limit) || input.limit < 1 || input.limit > 100;
}

/**
 * The invites-tab page: PENDING invitations only (`accepted_at IS NULL` —
 * accepted ones appear on the members tab, so listing them here would be
 * redundant; expired ones stay listed because resend can still revive
 * them), optionally narrowed by `q` (lower-cased literal LIKE substring
 * over the email — the members tab's grammar, minus the name it has no
 * counterpart for) and `role`, in `(created_at DESC, id DESC)` order as an
 * offset page (staff turn its pages by number; an `offset` past the end
 * answers no rows and the true `total`). `total` counts the narrowed set and
 * `pendingCount` the whole pending set, both in the page's transaction —
 * the same two layers as the members page's `total`/`memberCount`.
 */
export async function listStaffInvitationsPage(
  db: AnyDb,
  context: DisclosureContext,
  input: StaffInvitationsPageInput,
): Promise<StaffInvitationsPage> {
  if (isOutOfRangeLimit(input)) {
    throw new RangeError(`page limit must be an integer in 1..100 (got ${input.limit})`);
  }
  const offset = input.offset ?? 0;
  if (!Number.isInteger(offset) || offset < 0) {
    throw new RangeError(`page offset must be a non-negative integer (got ${offset})`);
  }
  const role = input.role === undefined ? undefined : orgMemberRoleSchema.parse(input.role);
  const q = (input.q ?? "").trim();
  const pendingPredicates: SQL[] = [
    eq(orgStaffInvitations.organizationId, context.organizationId),
    isNull(orgStaffInvitations.acceptedAt),
  ];
  const predicates: SQL[] = [...pendingPredicates];
  if (role !== undefined) predicates.push(eq(orgStaffInvitations.role, role));
  if (q !== "") {
    const pattern = `%${escapeLikePattern(q.toLowerCase())}%`;
    predicates.push(sql`lower(${orgStaffInvitations.email}) LIKE ${pattern}`);
  }
  return await withTransaction(db, async (tx) => {
    const [countRow] = await tx
      .select({ total: sql<number>`count(*)::int` })
      .from(orgStaffInvitations)
      .where(and(...predicates));
    const [pendingRow] = await tx
      .select({ total: sql<number>`count(*)::int` })
      .from(orgStaffInvitations)
      .where(and(...pendingPredicates));
    const rows = await tx
      .select({
        invitationId: orgStaffInvitations.id,
        email: orgStaffInvitations.email,
        role: orgStaffInvitations.role,
        createdAt: orgStaffInvitations.createdAt,
        expiresAt: orgStaffInvitations.expiresAt,
        copyable: sql<boolean>`(${orgStaffInvitations.tokenSealed} IS NOT NULL AND ${orgStaffInvitations.expiresAt} > now())`,
        expired: sql<boolean>`(${orgStaffInvitations.expiresAt} <= now())`,
      })
      .from(orgStaffInvitations)
      .where(and(...predicates))
      .orderBy(desc(orgStaffInvitations.createdAt), desc(orgStaffInvitations.id))
      .limit(input.limit)
      .offset(offset);
    return {
      rows,
      total: countRow?.total ?? 0,
      pendingCount: pendingRow?.total ?? 0,
    };
  });
}

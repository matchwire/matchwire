import {
  candidateAuthAccounts,
  candidateAuthUsers,
  type Database,
  persons,
  staffAuthAccounts,
  staffAuthUsers,
  type Transaction,
} from "@matchwire/db";
import type { GenericEndpointContext } from "better-auth";
import { APIError, getSessionFromCtx } from "better-auth/api";
import { verifyPassword } from "better-auth/crypto";
import { and, eq, isNotNull } from "drizzle-orm";
import { getRequestlessFixedT } from "../i18n/i18next.server";

/**
 * Cross-realm password reuse ban (ADR-0098): setting a password
 * in one realm that scrypt-verifies against the SAME person's credential in
 * the other realm is refused with one fixed message. The check runs at the
 * only moments plaintext exists (sign-up, change, set, reset, invitation
 * acceptance) — never retroactively. Known tradeoff (accepted in the spec):
 * a fully-hijacked session could probe the other realm's password through
 * this refusal; better-auth's built-in limiter throttles those paths in
 * production, and the structural upside (a leaked candidate password never
 * opens the hiring panel) is the point.
 */

export type AuthRealm = "candidate" | "staff";

export const PASSWORD_REUSED_CODE = "PASSWORD_REUSED_ACROSS_REALM";

export const RESET_PASSWORD_IDENTIFIER_PREFIX = "reset-password:";

const REALM_TABLES = {
  candidate: { users: candidateAuthUsers, accounts: candidateAuthAccounts },
  staff: { users: staffAuthUsers, accounts: staffAuthAccounts },
} as const;

/** The person's credential hashes in `realm` (normally 0 or 1). */
async function credentialHashes(
  db: Database | Transaction,
  realm: AuthRealm,
  personId: string,
): Promise<string[]> {
  const { users, accounts } = REALM_TABLES[realm];
  const rows = await db
    .select({ password: accounts.password })
    .from(accounts)
    .innerJoin(users, eq(accounts.userId, users.id))
    .where(
      and(
        eq(users.personId, personId),
        eq(accounts.providerId, "credential"),
        isNotNull(accounts.password),
      ),
    );
  return rows.map((row) => row.password).filter((hash): hash is string => hash !== null);
}

/**
 * True when `plaintext` matches one of the person's `realm` credentials. A
 * caller inside a transaction hands that transaction in, so the read rides
 * its connection.
 */
export async function passwordReusedInRealm(
  db: Database | Transaction,
  realm: AuthRealm,
  personId: string,
  plaintext: string,
): Promise<boolean> {
  for (const hash of await credentialHashes(db, realm, personId)) {
    if (await verifyPassword({ hash, password: plaintext })) return true;
  }
  return false;
}

/**
 * Person lookup for the candidate SIGN-UP arm (no auth user exists yet):
 * the person with that email, if any — `persons.email` is globally unique,
 * so the lookup needs no scoping.
 */
export async function personIdByEmail(db: Database, email: string): Promise<string | null> {
  const [person] = await db
    .select({ id: persons.id })
    .from(persons)
    .where(eq(persons.email, email))
    .limit(1);
  return person?.id ?? null;
}

/**
 * The one stable refusal both directions throw. The message resolves from
 * the `auth` catalog ja-fixed (getRequestlessFixedT — no request reaches
 * this hook): it is only the raw-API fallback, and the UI path re-maps by
 * `code` into the request locale (auth/*-actions refusal mappers).
 */
function passwordReusedError(): APIError {
  return new APIError("BAD_REQUEST", {
    message: getRequestlessFixedT()("auth:errors.passwordReused"),
    code: PASSWORD_REUSED_CODE,
  });
}

async function personIdOfRealmUser(
  db: Database,
  realm: AuthRealm,
  userId: string,
): Promise<string | null> {
  const { users } = REALM_TABLES[realm];
  const [row] = await db
    .select({ personId: users.personId })
    .from(users)
    .where(eq(users.id, userId))
    .limit(1);
  return row?.personId ?? null;
}

/**
 * The ban's check on every plaintext moment, run from the realm's one
 * `hooks.before` (realm-before-hook.server.ts): candidate sign-up (the
 * person may already hold a staff account), change-password / set-password
 * (session user), and reset-password (the token identifies the user —
 * better-auth stores it as `reset-password:<token>` in the verification
 * table; an unrecognized format skips the check rather than breaking
 * resets, and the integration suite pins the current format). It answers
 * by throwing or by returning nothing — never a value.
 */
export function crossRealmPasswordBan(db: Database, realm: AuthRealm) {
  const otherRealm: AuthRealm = realm === "candidate" ? "staff" : "candidate";
  return async (ctx: GenericEndpointContext): Promise<void> => {
    const path = ctx.path;
    const isSignUp = realm === "candidate" && path === "/sign-up/email";
    const isPasswordSet =
      path === "/change-password" || path === "/set-password" || path === "/reset-password";
    if (!isSignUp && !isPasswordSet) return;
    const body = (ctx.body ?? {}) as Record<string, unknown>;
    const plaintext = isSignUp ? body.password : body.newPassword;
    if (typeof plaintext !== "string" || plaintext === "") return;

    let personId: string | null = null;
    if (isSignUp) {
      const email = typeof body.email === "string" ? body.email.trim().toLowerCase() : "";
      if (email === "") return;
      personId = await personIdByEmail(db, email);
    } else if (path === "/reset-password") {
      const token = typeof body.token === "string" ? body.token : "";
      if (token === "") return;
      const verification = await ctx.context.internalAdapter.findVerificationValue(
        `${RESET_PASSWORD_IDENTIFIER_PREFIX}${token}`,
      );
      const userId = verification?.value;
      if (typeof userId !== "string" || userId === "") return;
      personId = await personIdOfRealmUser(db, realm, userId);
    } else {
      const session = await getSessionFromCtx(ctx);
      const userId = (session?.user as { id?: unknown } | undefined)?.id;
      if (typeof userId !== "string") return;
      personId = await personIdOfRealmUser(db, realm, userId);
    }
    if (personId === null) return;
    if (await passwordReusedInRealm(db, otherRealm, personId, plaintext)) {
      throw passwordReusedError();
    }
  };
}

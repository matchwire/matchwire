import { APIError } from "better-auth/api";
import { generateRandomString, symmetricEncrypt } from "better-auth/crypto";
import type { betterAuth } from "better-auth";
import { isRecentlyVerified, markSessionVerified } from "./recent-verification.server";

/**
 * A realm's two-factor REGISTRATION the way better-auth 1.6's enable wrote
 * it: a fresh secret and ten backup codes, encrypted under the
 * realm secret, on a NEW second-factor row (starting over replaces the row,
 * which is what voids every earlier setup seal), `verified` carried over
 * from the row it replaces, and `twoFactorEnabled` untouched — the flip
 * stays with the plugin's own verification (verify-totp for the staff
 * realm, verify-otp for the candidate realm).
 *
 * Why not the plugin's enable: 1.7's `enableTwoFactor` refuses a user whose
 * registration is already verified (`TOTP_ALREADY_ENABLED` — the staff
 * realm's re-enroll replaces the registration and its codes),
 * updates an unverified row IN PLACE (the seal would keep opening after a
 * restart), and for the candidate realm its `otp` method flips the flag at
 * once with no row and no backup codes while its `totp` method is refused
 * with the authenticator surface off. The password gate is the plugin's
 * `shouldRequirePassword`: a credential holder re-enters the password; an
 * account with no credential is admitted only where the realm allows a
 * passwordless registration (the candidate realm's `allowPasswordless`).
 * An accepted password sets the session's last-verified time
 * (recent-verification.server.ts).
 *
 * One call leaves the password question out (docs/decisions/0273): a
 * password holder who sends no password, whose session was verified less
 * than `skipPasswordWithinSeconds` ago, and who has no two-factor
 * registration yet. A person whose two-factor is on, or who holds a
 * confirmed registration row, is always asked — starting over replaces the
 * backup codes they hold. A password that IS sent is always checked, and a
 * start let through without one leaves the last-verified time alone. The
 * rule is `startMaySkipPassword`, and `twoFactorStartAsksPassword` answers
 * from it for a face deciding whether to draw the password field.
 */

type AnyAuth = ReturnType<typeof betterAuth>;
type AuthContext = Awaited<AnyAuth["$context"]>;

interface RealmAuth {
  api: {
    getSession: (input: { headers: Headers }) => Promise<{
      user: { id: string; email: string; twoFactorEnabled?: boolean | null };
      session: { token: string; lastVerifiedAt?: unknown };
    } | null>;
  };
  $context: Promise<AuthContext>;
}

export interface TwoFactorRegistration {
  /** The TOTP secret as the plugin keeps it: the raw string, never disclosed by the candidate realm. */
  secret: string;
  backupCodes: string[];
  email: string;
}

const TWO_FACTOR_MODEL = "twoFactor";

/** Ten `xxxxx-xxxxx` codes — the plugin's own backup-code shape. */
function generateBackupCodes(): string[] {
  return Array.from({ length: 10 }, () => generateRandomString(10, "a-z", "0-9", "A-Z")).map(
    (code) => `${code.slice(0, 5)}-${code.slice(5)}`,
  );
}

/**
 * What the start's password question is decided from, read the one way both
 * the question and the write read it: the session, the person's password
 * account, and the second-factor row a start would replace.
 */
async function readStartGround(auth: RealmAuth, request: Request) {
  const session = await auth.api.getSession({ headers: request.headers });
  if (session === null) return null;
  const ctx = await auth.$context;
  const credential = (await ctx.internalAdapter.findAccounts(session.user.id)).find(
    (account) => account.providerId === "credential" && typeof account.password === "string",
  );
  const where = [{ field: "userId", value: session.user.id }];
  const existing = await ctx.adapter.findOne<{ verified: boolean | null }>({
    model: TWO_FACTOR_MODEL,
    where,
  });
  return {
    session,
    ctx,
    credential,
    where,
    carriedVerified: existing !== null && existing.verified !== false,
  };
}

/**
 * The one rule for leaving the password out of a start (docs/decisions/0273):
 * a password holder whose two-factor is off, who holds no confirmed
 * registration row, and whose session was verified less than
 * `withinSeconds` ago. The start's write and the question a face asks
 * before drawing the field both read it, so the two never disagree.
 */
export function startMaySkipPassword(input: {
  holdsPassword: boolean;
  twoFactorEnabled: boolean;
  holdsConfirmedRegistration: boolean;
  session: { lastVerifiedAt?: unknown };
  withinSeconds: number;
}): boolean {
  return (
    input.holdsPassword &&
    !input.twoFactorEnabled &&
    !input.holdsConfirmedRegistration &&
    isRecentlyVerified(input.session, input.withinSeconds)
  );
}

function skipsPassword(
  ground: NonNullable<Awaited<ReturnType<typeof readStartGround>>>,
  withinSeconds: number,
): boolean {
  return startMaySkipPassword({
    holdsPassword: ground.credential !== undefined,
    twoFactorEnabled: ground.session.user.twoFactorEnabled === true,
    holdsConfirmedRegistration: ground.carriedVerified,
    session: ground.session.session,
    withinSeconds,
  });
}

/**
 * Whether a start by this request's session asks for the password, by the
 * same test the write below asks it: a password holder the rule above does
 * not let through, and a person with no password where the realm does not
 * allow a passwordless registration (`allowPasswordless`, the value the
 * caller hands the write). A request with no session is answered as asked,
 * the side that lets nothing through.
 */
export async function twoFactorStartAsksPassword(
  auth: RealmAuth,
  request: Request,
  input: { withinSeconds: number; allowPasswordless: boolean },
): Promise<boolean> {
  const ground = await readStartGround(auth, request);
  if (ground === null) return true;
  return (
    !skipsPassword(ground, input.withinSeconds) &&
    (ground.credential !== undefined || !input.allowPasswordless)
  );
}

export async function rewriteTwoFactorRegistration(
  auth: RealmAuth,
  request: Request,
  input: {
    password?: string;
    allowPasswordless: boolean;
    /** Set by a caller whose operation may skip the password for a not-yet-registered person. */
    skipPasswordWithinSeconds?: number;
  },
): Promise<TwoFactorRegistration> {
  const ground = await readStartGround(auth, request);
  if (ground === null) {
    throw new APIError("UNAUTHORIZED", { code: "UNAUTHORIZED", message: "Unauthorized" });
  }
  const { session, ctx, credential, where, carriedVerified } = ground;
  const passwordSent = input.password !== undefined && input.password !== "";
  const skipPassword =
    !passwordSent &&
    input.skipPasswordWithinSeconds !== undefined &&
    skipsPassword(ground, input.skipPasswordWithinSeconds);
  if (!skipPassword && (credential !== undefined || !input.allowPasswordless)) {
    const verified =
      credential !== undefined &&
      passwordSent &&
      (await ctx.password.verify({
        hash: credential.password as string,
        password: input.password as string,
      }));
    if (!verified) {
      throw new APIError("BAD_REQUEST", { code: "INVALID_PASSWORD", message: "Invalid password" });
    }
    // A password typed and accepted: the session was verified just now.
    await markSessionVerified(auth, session.session.token);
  }
  const secret = generateRandomString(32);
  const backupCodes = generateBackupCodes();
  const [encryptedSecret, encryptedBackupCodes] = await Promise.all([
    symmetricEncrypt({ key: ctx.secretConfig, data: secret }),
    symmetricEncrypt({ key: ctx.secretConfig, data: JSON.stringify(backupCodes) }),
  ]);
  await ctx.adapter.deleteMany({ model: TWO_FACTOR_MODEL, where });
  await ctx.adapter.create({
    model: TWO_FACTOR_MODEL,
    data: {
      secret: encryptedSecret,
      backupCodes: encryptedBackupCodes,
      userId: session.user.id,
      verified: carriedVerified,
    },
  });
  return { secret, backupCodes, email: session.user.email };
}

const BASE32_ALPHABET = "ABCDEFGHIJKLMNOPQRSTUVWXYZ234567";

/** RFC 4648 base32 without padding — the alphabet an authenticator app reads a TOTP secret in. */
export function base32Encode(bytes: Uint8Array): string {
  let bits = 0;
  let value = 0;
  let out = "";
  for (const byte of bytes) {
    value = (value << 8) | byte;
    bits += 8;
    while (bits >= 5) {
      out += BASE32_ALPHABET[(value >>> (bits - 5)) & 31];
      bits -= 5;
    }
  }
  if (bits > 0) out += BASE32_ALPHABET[(value << (5 - bits)) & 31];
  return out;
}

/**
 * The `otpauth://` URI the plugin's enable answered with — same label,
 * same parameters, same order — so the authenticator-app QR is unchanged
 * (`@better-auth/utils`'s `generateQRCode`: the secret's UTF-8 bytes in
 * base32, six digits, thirty seconds).
 */
export function totpAuthUri(input: { issuer: string; account: string; secret: string }): string {
  const params = new URLSearchParams({
    secret: base32Encode(new TextEncoder().encode(input.secret)),
    issuer: input.issuer,
    digits: "6",
    period: "30",
  });
  return `otpauth://totp/${encodeURIComponent(input.issuer)}:${encodeURIComponent(input.account)}?${params.toString()}`;
}

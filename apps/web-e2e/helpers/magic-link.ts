import { createHash, randomBytes } from "node:crypto";
import { withDbAt } from "./db";

/**
 * The magic-link entrance's seeded legs (ADR-0161), shared by every lane whose
 * server boots with a CONFIGURED mailer (the org-signup lane and the legal
 * lane). e2e has no mail capture: the verification row is seeded directly
 * and the verify URL hand-built with exactly the parameters the /signin
 * action wires — the established org-signup convention. Each seed takes the
 * lane's database URL, because the lanes keep port-keyed twins (helpers/db.ts).
 */

/** Candidate auth refuses sign-up at zero organizations — seed one idempotently. */
export async function ensureOrganization(databaseUrl: string): Promise<void> {
  await withDbAt(databaseUrl, (client) =>
    client.query(
      `INSERT INTO organizations (name)
       SELECT 'Sign-in Hiring Team'
        WHERE NOT EXISTS (SELECT 1 FROM organizations)`,
    ),
  );
}

/**
 * The stored form of a magic-link token: the candidate realm mounts the plugin
 * with `storeToken: "hashed"` (GHSA-965c-763c-88jm), whose hasher is
 * SHA-256 of the token, base64url without padding
 * (`better-auth/dist/plugins/magic-link/utils.mjs` `defaultKeyHasher`).
 * The unit test checks our encoding against a fixed example. The sign-in
 * journey exercises the plugin's verification of a seeded link.
 */
export function hashMagicToken(token: string): string {
  return createHash("sha256").update(token, "utf8").digest("base64url");
}

/** The row's identifier: the 1.7 plugin namespaces the stored token. */
export function magicLinkIdentifier(token: string): string {
  return `magic-link:${hashMagicToken(token)}`;
}

/**
 * The row's value: the 1.7 plugin's send writes `{ type: "magic-link", email,
 * name }` and its verify parses the row with a STRICT schema whose `type`
 * literal is required (`better-auth/dist/plugins/magic-link/index.mjs`
 * `magicLinkRecordSchema`) — a row without it is `INVALID_TOKEN`, however
 * well its identifier matches. `magic-link.test.ts` pins the shape.
 */
export function magicLinkRecord(email: string): string {
  return JSON.stringify({ type: "magic-link", email });
}

/** Seed the verification row the way the plugin's send would (hashed token store, typed record). */
export async function seedMagicToken(databaseUrl: string, email: string): Promise<string> {
  const token = randomBytes(16).toString("hex");
  await withDbAt(databaseUrl, (client) =>
    client.query(
      `INSERT INTO candidate_auth_verifications (identifier, value, expires_at)
       VALUES ($1, $2, now() + interval '5 minutes')`,
      [magicLinkIdentifier(token), magicLinkRecord(email)],
    ),
  );
  return token;
}

/**
 * The verify URL with the exact parameters the /signin action wires: a
 * `null` claim is the plain `/welcome` landing, a string claim the signed
 * new-account marker, and `returnTo` rides on the callback, the welcome and
 * the error landing alike.
 */
export function verifyUrlWithClaim(token: string, claim: string | null, returnTo?: string): string {
  const welcome = claim === null ? "/welcome" : `/welcome?claim=${encodeURIComponent(claim)}`;
  const withReturnTo = (path: string) =>
    returnTo === undefined
      ? path
      : `${path}${path.includes("?") ? "&" : "?"}returnTo=${encodeURIComponent(returnTo)}`;
  const params = new URLSearchParams({
    token,
    callbackURL: returnTo ?? "/",
    newUserCallbackURL: withReturnTo(welcome),
    errorCallbackURL: withReturnTo("/signin"),
  });
  return `/api/auth/magic-link/verify?${params.toString()}`;
}

/**
 * Seed the signed, unconsumed marker that the magic-link send action would
 * mint, under the lanes' pinned candidate auth secret.
 */
export async function seedWelcomeClaim(databaseUrl: string): Promise<string> {
  const payload = `${Date.now()}.${crypto.randomUUID()}`;
  const key = await crypto.subtle.importKey(
    "raw",
    new TextEncoder().encode("e2e-candidate-auth-secret"),
    { name: "HMAC", hash: "SHA-256" },
    false,
    ["sign"],
  );
  const signature = await crypto.subtle.sign("HMAC", key, new TextEncoder().encode(payload));
  const claim = `${payload}.${Buffer.from(signature).toString("base64url")}`;
  await withDbAt(databaseUrl, (client) =>
    client.query(
      `INSERT INTO candidate_auth_verifications (identifier, value, expires_at)
       VALUES ($1, 'pending', now() + interval '10 minutes')`,
      [`welcome:${claim}`],
    ),
  );
  return claim;
}

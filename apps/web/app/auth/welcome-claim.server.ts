import { createHmac, randomUUID, timingSafeEqual } from "node:crypto";
import { candidateAuthVerifications, getDb } from "@matchwire/db";
import { and, eq, gt, like, lte } from "drizzle-orm";
import { createCookie } from "react-router";
import { resolveCandidateAuthSecret } from "./candidate.server";

const CLAIM_TTL_MS = 10 * 60 * 1000;
export const welcomeClaimCookie = createCookie("mw_welcome_claim", {
  httpOnly: true,
  maxAge: 10 * 60,
  path: "/welcome",
  sameSite: "lax",
  secrets: [resolveCandidateAuthSecret(process.env)],
  secure: process.env.NODE_ENV === "production",
});

function signature(payload: string): Buffer {
  return createHmac("sha256", resolveCandidateAuthSecret(process.env)).update(payload).digest();
}
export function newWelcomeClaim(now = new Date()): string {
  const payload = `${now.getTime()}.${randomUUID()}`;
  return `${payload}.${signature(payload).toString("base64url")}`;
}

export function verifyWelcomeClaim(claim: string, now = new Date()): { issuedAt: Date } | null {
  const [stamp, nonce, encoded, extra] = claim.split(".");
  if (stamp === undefined || nonce === undefined || encoded === undefined || extra !== undefined) {
    return null;
  }
  const millis = Number(stamp);
  if (
    !Number.isSafeInteger(millis) ||
    millis > now.getTime() ||
    now.getTime() - millis > CLAIM_TTL_MS
  ) {
    return null;
  }
  const actual = Buffer.from(encoded, "base64url");
  const expected = signature(`${stamp}.${nonce}`);
  if (actual.length !== expected.length || !timingSafeEqual(actual, expected)) return null;
  return { issuedAt: new Date(millis) };
}
const identifierOf = (claim: string): string => `welcome:${claim}`;

export async function registerWelcomeClaim(claim: string, now = new Date()): Promise<void> {
  const verified = verifyWelcomeClaim(claim, now);
  if (verified === null) throw new Error("invalid welcome claim");
  await getDb().transaction(async (tx) => {
    // Existing-account magic links never visit /welcome, so their marker has
    // no consume leg. Opportunistically reap expired markers on every mint;
    // the fixed prefix keeps Better Auth's other verification rows untouched.
    await tx
      .delete(candidateAuthVerifications)
      .where(
        and(
          like(candidateAuthVerifications.identifier, "welcome:%"),
          lte(candidateAuthVerifications.expiresAt, now),
        ),
      );
    await tx.insert(candidateAuthVerifications).values({
      identifier: identifierOf(claim),
      value: "pending",
      expiresAt: new Date(verified.issuedAt.getTime() + CLAIM_TTL_MS),
    });
  });
}

export async function revokeWelcomeClaim(claim: string): Promise<void> {
  await getDb()
    .delete(candidateAuthVerifications)
    .where(eq(candidateAuthVerifications.identifier, identifierOf(claim)));
}

export async function consumeWelcomeClaim(claim: string, now = new Date()): Promise<boolean> {
  const rows = await getDb()
    .delete(candidateAuthVerifications)
    .where(
      and(
        eq(candidateAuthVerifications.identifier, identifierOf(claim)),
        gt(candidateAuthVerifications.expiresAt, now),
      ),
    )
    .returning({ id: candidateAuthVerifications.id });
  return rows.length === 1;
}

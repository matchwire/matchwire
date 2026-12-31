import { createHmac, timingSafeEqual } from "node:crypto";
import { candidateAuthUsers, candidateAuthVerifications, getDb, persons } from "@matchwire/db";
import { and, count, desc, eq, gt, max } from "drizzle-orm";
import { createContext, type RouterContextProvider } from "react-router";
import { CANDIDATE_TWO_FACTOR_COOKIE_NAME } from "../session.server";
import { resolveCandidateAuthSecret } from "./candidate-auth-secret.server";
import { requestAfterAnswer } from "./recent-verification.server";

/**
 * The challenge page needs pending state for display only. Keep verification and
 * consumption inside the auth library. Check the internal identifier format when updating
 * the dependency.
 */

export const TWO_FACTOR_OTP_IDENTIFIER_PREFIX = "2fa-otp-";

const SIGNATURE_BASE64_LENGTH = 44;

/** One send's row count and window, aggregated over `2fa-otp-<pendingId>`. */
interface OtpSendState {
  sends: number;
  expiresAt: string | null;
}

export interface CandidateSmsChallenge {
  /** The signed cookie's raw value — better-auth's challenge key. */
  pendingId: string;
  userId: string;
  personId: string;
  /** The account's verified number (callers mask; null = no number). */
  phone: string | null;
  /** Codes sent for this challenge whose window is still open. */
  sends: number;
  /** The latest open code window's end, for the countdown; null = no code. */
  expiresAt: string | null;
}

/**
 * Extract and verify the pending cookie's signed value. Returns null for a
 * missing cookie, a malformed value, or a bad signature — never throws.
 */
function readCandidateTwoFactorPendingId(request: Request): string | null {
  const header = request.headers.get("cookie");
  if (header === null) return null;
  const names = new Set([
    CANDIDATE_TWO_FACTOR_COOKIE_NAME,
    `__Secure-${CANDIDATE_TWO_FACTOR_COOKIE_NAME}`,
  ]);
  for (const part of header.split(";")) {
    const equalsPos = part.indexOf("=");
    if (equalsPos < 0 || !names.has(part.slice(0, equalsPos).trim())) continue;
    let value: string;
    try {
      value = decodeURIComponent(part.slice(equalsPos + 1).trim());
    } catch {
      return null;
    }
    const signaturePos = value.lastIndexOf(".");
    if (signaturePos < 1) return null;
    const signed = value.slice(0, signaturePos);
    const signature = value.slice(signaturePos + 1);
    // better-call's signature shape: 44 base64 chars, padded.
    if (signature.length !== SIGNATURE_BASE64_LENGTH || !signature.endsWith("=")) return null;
    const expected = createHmac("sha256", resolveCandidateAuthSecret(process.env))
      .update(signed)
      .digest("base64");
    const a = Buffer.from(signature);
    const b = Buffer.from(expected);
    return a.length === b.length && timingSafeEqual(a, b) ? signed : null;
  }
  return null;
}

/** Open-window send rows for one challenge/enrollment key. */
export async function candidateSmsOtpSendState(key: string): Promise<OtpSendState> {
  const [row] = await getDb()
    .select({ sends: count(), latest: max(candidateAuthVerifications.expiresAt) })
    .from(candidateAuthVerifications)
    .where(
      and(
        eq(candidateAuthVerifications.identifier, `${TWO_FACTOR_OTP_IDENTIFIER_PREFIX}${key}`),
        gt(candidateAuthVerifications.expiresAt, new Date()),
      ),
    );
  return {
    sends: row?.sends ?? 0,
    expiresAt: row?.latest?.toISOString() ?? null,
  };
}

/**
 * The live challenge behind this request's pending cookie, or null (no
 * cookie, bad signature, or an expired/consumed pending row).
 */
export async function getCandidateSmsChallenge(
  request: Request,
): Promise<CandidateSmsChallenge | null> {
  const pendingId = readCandidateTwoFactorPendingId(request);
  if (pendingId === null) return null;
  const db = getDb();
  const [pending] = await db
    .select({ value: candidateAuthVerifications.value })
    .from(candidateAuthVerifications)
    .where(
      and(
        eq(candidateAuthVerifications.identifier, pendingId),
        gt(candidateAuthVerifications.expiresAt, new Date()),
      ),
    )
    .orderBy(desc(candidateAuthVerifications.createdAt))
    .limit(1);
  if (pending === undefined) return null;
  const [user] = await db
    .select({ personId: candidateAuthUsers.personId, phone: persons.phone })
    .from(candidateAuthUsers)
    .innerJoin(persons, eq(candidateAuthUsers.personId, persons.id))
    .where(eq(candidateAuthUsers.id, pending.value))
    .limit(1);
  if (user === undefined) return null;
  const sendState = await candidateSmsOtpSendState(pendingId);
  return {
    pendingId,
    userId: pending.value,
    personId: user.personId,
    phone: user.phone,
    sends: sendState.sends,
    expiresAt: sendState.expiresAt,
  };
}

/**
 * The headers of an answer that started a challenge, held for the rest of
 * the same request. Set only by the server's own action, never from what the
 * browser sent.
 */
const challengeAnswer = createContext<Headers | null>(null);

/**
 * Hold the answer that starts a challenge (the password action's) so the
 * loader of the same request can read the challenge behind it.
 * A page send without JavaScript runs the action and then the loader in ONE
 * request, and that loader still sees the cookies the browser sent, before
 * the answer's pending cookie: without this, it finds no challenge, sends no
 * arrival code, and draws neither the masked number nor the remaining time.
 * A send from script asks for the action alone, and the loader runs in the
 * next request with the cookie on it, so nothing reads the held answer.
 */
export function holdCandidateChallengeAnswer(
  context: Readonly<RouterContextProvider>,
  answer: Headers,
): void {
  context.set(challengeAnswer, answer);
}

/**
 * The request to read the challenge with: the request itself, or, when this
 * request's action held a challenge's answer, the same request with the
 * answer's cookies laid over the ones the browser sent.
 */
export function candidateChallengeRequest(
  request: Request,
  context: Readonly<RouterContextProvider>,
): Request {
  const answer = context.get(challengeAnswer);
  return answer === null ? request : requestAfterAnswer(request, answer);
}

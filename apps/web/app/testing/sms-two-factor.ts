import { createHash } from "node:crypto";
import { candidateAuthVerifications, type Database } from "@matchwire/db";
import { desc, eq, like } from "drizzle-orm";

/**
 * The adapter stores only hashed codes. Exercise the verification path using a
 * deterministic test value without depending on SMS delivery.
 */

export const TEST_SMS_OTP_CODE = "123456";

/** Force the LATEST live better-auth OTP row to a known code. */
export async function forceCandidateSmsOtp(db: Database): Promise<void> {
  const [row] = await db
    .select({ id: candidateAuthVerifications.id })
    .from(candidateAuthVerifications)
    .where(like(candidateAuthVerifications.identifier, "2fa-otp-%"))
    .orderBy(desc(candidateAuthVerifications.createdAt))
    .limit(1);
  if (row === undefined) throw new Error("no live 2fa-otp row to force");
  const hashed = createHash("sha256").update(TEST_SMS_OTP_CODE).digest("base64url");
  await db
    .update(candidateAuthVerifications)
    .set({ value: `${hashed}:0` })
    .where(eq(candidateAuthVerifications.id, row.id));
}

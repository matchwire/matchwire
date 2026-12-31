import { generateSync } from "otplib";

/**
 * A 6-digit code the given TOTP secret cannot accept right now. `000000`
 * would pass a few times in a million; this one is checked against every
 * window the server accepts (the current one and its neighbours) plus one
 * more on each side, so a walk that needs a REJECTED code never flakes into
 * an accepted one.
 */
export function rejectedTotpCode(secret: string): string {
  const now = Math.floor(Date.now() / 1000);
  const live = new Set(
    [-60, -30, 0, 30, 60].map((offset) => generateSync({ secret, epoch: now + offset })),
  );
  for (let candidate = 0; ; candidate += 1) {
    const code = String(candidate).padStart(6, "0");
    if (!live.has(code)) return code;
  }
}

import { generateSync } from "otplib";

/**
 * A 6-digit code the given TOTP secret cannot accept right now. `000000`
 * would pass a few times in a million; this one is checked against every
 * window better-auth accepts (the current one and its neighbours) plus one
 * more on each side, so a test that needs a REJECTED code never flakes into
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

/**
 * A registration seal with one bit flipped, in the ciphertext or in the
 * authentication tag. The flip is made on the DECODED bytes: swapping a
 * base64url character can land on the unused low bits of a segment's last
 * character and decode to the very same bytes — a "tampering" the cipher
 * rightly cannot see. The tag flip is the one no plaintext check can catch
 * by accident: only authentication refuses it.
 */
export function tamperedSeal(seal: string, where: "ciphertext" | "tag" = "ciphertext"): string {
  const [version, iv, ciphertext, tag] = seal.split(".") as [string, string, string, string];
  const flip = (part: string): string => {
    const bytes = Buffer.from(part, "base64url");
    const middle = Math.floor(bytes.length / 2);
    bytes[middle] = (bytes[middle] ?? 0) ^ 0x01;
    return bytes.toString("base64url");
  };
  return where === "tag"
    ? [version, iv, ciphertext, flip(tag)].join(".")
    : [version, iv, flip(ciphertext), tag].join(".");
}

/** Every byte a seal carries, as text — what an observer of the request body could read. */
export function sealBytesAsText(seal: string): string {
  return seal
    .split(".")
    .map((part) => Buffer.from(part, "base64url").toString("latin1"))
    .join("\n");
}

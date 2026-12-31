import { createCipheriv, createDecipheriv, hkdfSync, randomBytes } from "node:crypto";

/**
 * The staff invitation token's seal (ADR-0245): the plaintext token an
 * invitation URL carries is stored beside its sha256 in a form the web tier
 * can OPEN again while the invitation is valid, so "copy invitation URL"
 * hands out the SAME URL every time instead of re-issuing. The seal is
 * AES-256-GCM under a key derived once per process from a root secret the
 * CALLER provides — `@matchwire/db` reads no environment; the web tier
 * derives it from the staff realm's own secret, and the HKDF `info` pins this
 * use so a second purpose derived from the same root gets an independent key.
 *
 * `open` answers `null` for anything it cannot read — a foreign format, a
 * key rotated since sealing, a tampered IV/ciphertext/tag — and never says
 * which: the caller's one answer is "re-send the invitation".
 *
 * The seal itself is purpose-keyed (`createPurposeSealer`): every use names
 * its own HKDF `info`, so a value sealed for one purpose never opens under
 * another's key. The invitation token is the first use; the web tier's
 * transient TOTP-registration carrier is the second, with a label of its own.
 */
export interface Sealer {
  /** Seal a plaintext; a fresh IV every call, so equal plaintexts never seal equal. */
  seal(plaintext: string): string;
  /** Open a sealed value back to its plaintext, or `null` when the seal does not read. */
  open(sealed: string): string | null;
}

export type StaffInvitationSealer = Sealer;

/** The seal's wire prefix — a second format would take `v2` beside it. */
const SEAL_VERSION = "v1";
/** HKDF `info` (the purpose label): the root secret is shared, the derived key is not. */
const HKDF_INFO = "matchwire/staff-invitation-token/v1";
const KEY_BYTES = 32;
const IV_BYTES = 12;
const TAG_BYTES = 16;

export function createStaffInvitationSealer(rootSecret: string): StaffInvitationSealer {
  if (rootSecret === "") throw new Error("staff invitation sealer needs a non-empty root secret");
  return createPurposeSealer(rootSecret, HKDF_INFO);
}

/**
 * A seal under the key HKDF derives from `rootSecret` for ONE purpose label.
 * Two labels over the same root give two independent keys, which is what
 * lets a second use share the root without sharing the key.
 */
export function createPurposeSealer(rootSecret: string, purpose: string): Sealer {
  if (rootSecret === "" || purpose === "") {
    throw new Error("a sealer needs a non-empty root secret and purpose label");
  }
  // No salt: the root is already a high-entropy secret, and the `info` label
  // is what separates this key from any sibling derived from the same root.
  const key = Buffer.from(hkdfSync("sha256", rootSecret, "", purpose, KEY_BYTES));
  return {
    seal(plaintext) {
      const iv = randomBytes(IV_BYTES);
      const cipher = createCipheriv("aes-256-gcm", key, iv);
      const ciphertext = Buffer.concat([cipher.update(plaintext, "utf8"), cipher.final()]);
      const tag = cipher.getAuthTag();
      return [
        SEAL_VERSION,
        iv.toString("base64url"),
        ciphertext.toString("base64url"),
        tag.toString("base64url"),
      ].join(".");
    },
    open(sealed) {
      const parts = sealed.split(".");
      if (parts.length !== 4 || parts[0] !== SEAL_VERSION) return null;
      const [, ivText, ciphertextText, tagText] = parts as [string, string, string, string];
      const iv = Buffer.from(ivText, "base64url");
      const ciphertext = Buffer.from(ciphertextText, "base64url");
      const tag = Buffer.from(tagText, "base64url");
      if (iv.length !== IV_BYTES || tag.length !== TAG_BYTES) return null;
      try {
        const decipher = createDecipheriv("aes-256-gcm", key, iv);
        decipher.setAuthTag(tag);
        return Buffer.concat([decipher.update(ciphertext), decipher.final()]).toString("utf8");
      } catch {
        return null;
      }
    },
  };
}

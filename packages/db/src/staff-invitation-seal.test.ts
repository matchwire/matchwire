import fc from "fast-check";
import { describe, expect, it } from "vitest";
import { createPurposeSealer, createStaffInvitationSealer } from "./staff-invitation-seal";

const ROOT = "test-root-secret-for-the-seal";

/**
 * Tamper with the DECODED bytes, never the base64url text: a segment whose
 * bit length is not a multiple of 6 carries unused low bits in its last
 * character, and flipping those re-decodes to the same bytes (the 22-char
 * tag has four such bits) — a "tampering" the cipher rightly cannot see.
 */
function flipFirstByte(part: string): string {
  const bytes = Buffer.from(part, "base64url");
  bytes[0] = (bytes[0] ?? 0) ^ 0x01;
  return bytes.toString("base64url");
}

describe("createStaffInvitationSealer", () => {
  const sealer = createStaffInvitationSealer(ROOT);

  it("round-trips any token under the same root (property)", () => {
    fc.assert(
      fc.property(fc.string({ minLength: 1, maxLength: 200 }), (token) => {
        expect(sealer.open(sealer.seal(token))).toBe(token);
      }),
    );
  });

  it("writes the v1.<iv>.<ciphertext>.<tag> shape in base64url, and seals the same token differently every call", () => {
    const token = "a-token-that-looks-like-base64url_0123456789";
    const first = sealer.seal(token);
    const second = sealer.seal(token);
    expect(first).toMatch(/^v1\.[A-Za-z0-9_-]{16}\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]{22}$/);
    expect(first).not.toBe(second);
    expect(first).not.toContain(token);
    expect(sealer.open(first)).toBe(token);
    expect(sealer.open(second)).toBe(token);
  });

  it("a different root cannot open it (the HKDF purpose label is not the separator, the root is)", () => {
    const other = createStaffInvitationSealer(`${ROOT}-rotated`);
    const sealed = sealer.seal("rotate-me");
    expect(other.open(sealed)).toBeNull();
    expect(sealer.open(other.seal("rotate-me"))).toBeNull();
  });

  it("a tampered IV, ciphertext or tag, and a foreign shape, each open to null", () => {
    const sealed = sealer.seal("tamper-me");
    const [version, iv, ciphertext, tag] = sealed.split(".") as [string, string, string, string];
    expect(sealer.open([version, flipFirstByte(iv), ciphertext, tag].join("."))).toBeNull();
    expect(sealer.open([version, iv, flipFirstByte(ciphertext), tag].join("."))).toBeNull();
    expect(sealer.open([version, iv, ciphertext, flipFirstByte(tag)].join("."))).toBeNull();
    expect(sealer.open(["v2", iv, ciphertext, tag].join("."))).toBeNull();
    expect(sealer.open([version, iv, ciphertext].join("."))).toBeNull();
    expect(sealer.open("")).toBeNull();
    expect(sealer.open("not-a-seal")).toBeNull();
    // A short IV is refused before the cipher ever sees it.
    expect(sealer.open([version, "AAAA", ciphertext, tag].join("."))).toBeNull();
  });

  it("refuses an empty root", () => {
    expect(() => createStaffInvitationSealer("")).toThrow(/non-empty root secret/);
  });

  it("still opens a seal made under the invitation key by hand (the purpose label is pinned)", () => {
    // HKDF-SHA256(ROOT, info "matchwire/staff-invitation-token/v1") with a
    // fixed IV of twelve 0x01 bytes, computed outside this module. A changed
    // label or derivation would strand every stored `token_sealed`.
    const sealedByHand =
      "v1.AQEBAQEBAQEBAQEB.XlC8KU7q2K2bwwy7SsLljYwUQtvwJg.Vv_DUJQ9VJswxqO7Bl4WlQ";
    expect(sealer.open(sealedByHand)).toBe("known-invitation-token");
  });
});

describe("createPurposeSealer", () => {
  it("two purposes over one root are independent keys: neither opens the other's seal", () => {
    const first = createPurposeSealer(ROOT, "matchwire/test-purpose-a/v1");
    const second = createPurposeSealer(ROOT, "matchwire/test-purpose-b/v1");
    const invitation = createStaffInvitationSealer(ROOT);
    const sealed = first.seal("for-purpose-a");
    expect(first.open(sealed)).toBe("for-purpose-a");
    expect(second.open(sealed)).toBeNull();
    expect(invitation.open(sealed)).toBeNull();
    expect(first.open(second.seal("for-purpose-b"))).toBeNull();
    expect(first.open(invitation.seal("an-invitation-token"))).toBeNull();
  });

  it("refuses an empty root or an empty purpose", () => {
    expect(() => createPurposeSealer("", "p")).toThrow(/non-empty root secret and purpose/);
    expect(() => createPurposeSealer(ROOT, "")).toThrow(/non-empty root secret and purpose/);
  });
});

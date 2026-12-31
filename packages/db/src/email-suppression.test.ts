import fc from "fast-check";
import { describe, expect, it } from "vitest";
import { hashEmailForSuppression, normalizeEmailForSuppression } from "./email-suppression";

/**
 * DB-free coverage of the suppression ledger's identity function (ADR-0124):
 * the trim+lowercase normalization and the SHA-256 hex hash both the writer
 * (`recordEmailSuppression`) and the readers (`isEmailSuppressed`) share.
 * The choke behavior itself (upsert, case-insensitive lookup) lives in
 * `email-suppression.integration.test.ts`.
 */

describe("normalizeEmailForSuppression", () => {
  it("trims and lowercases while preserving plus aliases", () => {
    expect(normalizeEmailForSuppression("  Foo@Example.COM \n")).toBe("foo@example.com");
    expect(normalizeEmailForSuppression("user+tag@example.com")).toBe("user+tag@example.com");
  });

  it("address normalization is idempotent", () => {
    fc.assert(
      fc.property(fc.string(), (raw) => {
        const once = normalizeEmailForSuppression(raw);
        expect(normalizeEmailForSuppression(once)).toBe(once);
      }),
    );
  });
});

describe("hashEmailForSuppression", () => {
  it("matches the independently computed hashlib SHA-256 reference", () => {
    // python3 -c "import hashlib; print(hashlib.sha256(b'foo@example.com').hexdigest())"
    const reference = "321ba197033e81286fedb719d60d4ed5cecaed170733cb4a92013811afc0e3b6";
    expect(hashEmailForSuppression("foo@example.com")).toBe(reference);
    // Case/whitespace variants of the same address hash identically.
    expect(hashEmailForSuppression("  Foo@Example.COM ")).toBe(reference);
  });

  it("produces 64 hex digits and distinguishes distinct normalized inputs", () => {
    fc.assert(
      fc.property(fc.string(), fc.string(), (a, b) => {
        const hashA = hashEmailForSuppression(a);
        expect(hashA).toMatch(/^[0-9a-f]{64}$/);
        if (normalizeEmailForSuppression(a) === normalizeEmailForSuppression(b)) {
          expect(hashEmailForSuppression(b)).toBe(hashA);
        } else {
          expect(hashEmailForSuppression(b)).not.toBe(hashA);
        }
      }),
    );
  });
});

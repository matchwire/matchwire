import fc from "fast-check";
import { describe, expect, it } from "vitest";
import { signWebhookPayload, WEBHOOK_SIGNATURE_HEADER } from "./webhook-transport";

/**
 * The pure Stripe-shaped signer produces deterministic
 * `t=,v1=` output verifiable by an independent HMAC implementation, with
 * property-based invariants (fast-check, the ADR-0045 posture).
 */

describe("signWebhookPayload", () => {
  it("produces the known vector — independently computed HMAC-SHA256 over '<t>.<body>'", () => {
    // Reference vector computed OUTSIDE this codebase (python hmac/hashlib):
    // secret  mw_whsec_testsecret
    // t       1751932800
    // body    {"hello":"world"}
    expect(signWebhookPayload("mw_whsec_testsecret", 1_751_932_800, '{"hello":"world"}')).toBe(
      "t=1751932800,v1=7a3586a391e18b553ff84d3653dc20698c65857ec7ea4d9df2baf57df7421768",
    );
  });

  it("is deterministic: identical inputs → identical signatures; a 1-byte body change → a different v1", () => {
    fc.assert(
      fc.property(
        fc.string({ minLength: 1 }),
        fc.integer({ min: 0, max: 4_102_444_800 }),
        fc.string(),
        (secret, timestampSec, body) => {
          const first = signWebhookPayload(secret, timestampSec, body);
          const second = signWebhookPayload(secret, timestampSec, body);
          expect(second).toBe(first);
          expect(first).toMatch(/^t=\d+,v1=[0-9a-f]{64}$/);
          expect(first.startsWith(`t=${timestampSec},v1=`)).toBe(true);
          // Any single-byte perturbation of the signed string changes the MAC.
          const perturbed = signWebhookPayload(secret, timestampSec, `${body}x`);
          expect(perturbed).not.toBe(first);
        },
      ),
    );
  });

  it("a different secret or timestamp never reproduces the signature", () => {
    fc.assert(
      fc.property(
        fc.string({ minLength: 1 }),
        fc.string({ minLength: 1 }),
        fc.integer({ min: 0, max: 4_102_444_800 }),
        fc.string(),
        (secretA, suffix, timestampSec, body) => {
          const a = signWebhookPayload(secretA, timestampSec, body);
          const b = signWebhookPayload(secretA + suffix, timestampSec, body);
          expect(b).not.toBe(a);
          const shifted = signWebhookPayload(secretA, timestampSec + 1, body);
          expect(shifted).not.toBe(a);
        },
      ),
    );
  });

  it("refuses a non-integer/negative timestamp and an empty secret (caller bugs)", () => {
    expect(() => signWebhookPayload("s", 1.5, "b")).toThrow(RangeError);
    expect(() => signWebhookPayload("s", -1, "b")).toThrow(RangeError);
    expect(() => signWebhookPayload("", 1, "b")).toThrow(RangeError);
  });

  it("exports the header name the worker stamps", () => {
    expect(WEBHOOK_SIGNATURE_HEADER).toBe("Matchwire-Signature");
  });
});

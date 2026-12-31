import { createHmac } from "node:crypto";
import fc from "fast-check";
import { describe, expect, it } from "vitest";
import { classifyResendEvent, isWithinReplayWindow, verifySvixSignature } from "./resend-webhook";

/**
 * The Svix-compatible verifier's scheme pin (ADR-0124): an independently
 * computed reference vector plus property tests — the
 * `webhook-transport.test.ts` discipline applied to the inbound direction.
 */

const sign = (key: Buffer, id: string, timestamp: string, payload: string): string =>
  `v1,${createHmac("sha256", key).update(`${id}.${timestamp}.${payload}`).digest("base64")}`;

describe("verifySvixSignature", () => {
  it("accepts an independently computed HMAC reference signature", () => {
    // python3: key=b"resend-reference-vector-key";
    //   secret="whsec_"+base64(key);
    //   mac=base64(hmac.new(key, f"{id}.{ts}.{body}".encode(), sha256).digest())
    // A fixture key published in this test on purpose — nothing real signs with it.
    const secret = "whsec_cmVzZW5kLXJlZmVyZW5jZS12ZWN0b3Ita2V5"; // betterleaks:allow
    const id = "msg_2f8x9AbCdEfGhIjKlMnOpQ";
    const timestamp = "1750000000";
    const payload =
      '{"type":"email.bounced","created_at":"2026-07-01T00:00:00.000Z",' +
      '"data":{"to":["bounce@example.com"],"bounce":{"type":"Permanent"}}}';
    const signatureHeader = "v1,NOKBpgAmBLJziwRNBZBf7LwBN4UKZr/9DQoNK3aPcM4=";
    expect(verifySvixSignature({ secret, id, timestamp, payload, signatureHeader })).toBe(true);
    // One byte of body perturbation must reject.
    expect(
      verifySvixSignature({ secret, id, timestamp, payload: `${payload} `, signatureHeader }),
    ).toBe(false);
  });

  it("accepts multiple v1 signatures when any one matches (AC5)", () => {
    const key = Buffer.from("multi-signature-key");
    const secret = `whsec_${key.toString("base64")}`;
    const valid = sign(key, "msg_1", "1750000000", "{}");
    const stale = sign(Buffer.from("rotated-away-key"), "msg_1", "1750000000", "{}");
    expect(
      verifySvixSignature({
        secret,
        id: "msg_1",
        timestamp: "1750000000",
        payload: "{}",
        signatureHeader: `${stale} ${valid}`,
      }),
    ).toBe(true);
  });

  it("accepts arbitrary correctly signed payloads and rejects changes to key, body, ID or time", () => {
    fc.assert(
      fc.property(
        fc.uint8Array({ minLength: 1, maxLength: 64 }),
        fc.string(),
        fc.integer({ min: 0, max: 4_102_444_800 }),
        fc.string(),
        (keyBytes, id, timestampSec, payload) => {
          const key = Buffer.from(keyBytes);
          const secret = `whsec_${key.toString("base64")}`;
          const timestamp = String(timestampSec);
          const signatureHeader = sign(key, id, timestamp, payload);
          expect(verifySvixSignature({ secret, id, timestamp, payload, signatureHeader })).toBe(
            true,
          );
          expect(
            verifySvixSignature({ secret, id, timestamp, payload: `${payload}x`, signatureHeader }),
          ).toBe(false);
          expect(
            verifySvixSignature({ secret, id: `${id}x`, timestamp, payload, signatureHeader }),
          ).toBe(false);
          expect(
            verifySvixSignature({
              secret,
              id,
              timestamp: `${timestampSec + 1}`,
              payload,
              signatureHeader,
            }),
          ).toBe(false);
          const otherKey = Buffer.concat([key, Buffer.from([0x01])]);
          expect(
            verifySvixSignature({
              secret: `whsec_${otherKey.toString("base64")}`,
              id,
              timestamp,
              payload,
              signatureHeader,
            }),
          ).toBe(false);
        },
      ),
    );
  });

  it("rejects non-v1 schemes, malformed entries and empty keys", () => {
    const key = Buffer.from("scheme-key");
    const secret = `whsec_${key.toString("base64")}`;
    const macOnly = sign(key, "msg_1", "1750000000", "{}").slice("v1,".length);
    expect(
      verifySvixSignature({
        secret,
        id: "msg_1",
        timestamp: "1750000000",
        payload: "{}",
        signatureHeader: `v0,${macOnly} garbage`,
      }),
    ).toBe(false);
    expect(
      verifySvixSignature({
        secret: "whsec_",
        id: "msg_1",
        timestamp: "1750000000",
        payload: "{}",
        signatureHeader: `v1,${macOnly}`,
      }),
    ).toBe(false);
  });
});

describe("isWithinReplayWindow", () => {
  it("accepts timestamps within five minutes either way and rejects outside values and NaN", () => {
    const nowMs = 1_750_000_000_000;
    expect(isWithinReplayWindow(1_750_000_000, nowMs)).toBe(true);
    expect(isWithinReplayWindow(1_750_000_000 - 299, nowMs)).toBe(true);
    expect(isWithinReplayWindow(1_750_000_000 + 299, nowMs)).toBe(true);
    expect(isWithinReplayWindow(1_750_000_000 - 301, nowMs)).toBe(false);
    expect(isWithinReplayWindow(1_750_000_000 + 301, nowMs)).toBe(false);
    expect(isWithinReplayWindow(Number.NaN, nowMs)).toBe(false);
  });
});

describe("classifyResendEvent", () => {
  it("records all recipients of Permanent bounces as hard_bounce", () => {
    const verdict = classifyResendEvent({
      type: "email.bounced",
      created_at: "2026-07-01T00:00:00.000Z",
      data: { to: ["a@example.com", "b@example.com"], bounce: { type: "Permanent" } },
    });
    expect(verdict).toMatchObject({
      kind: "record",
      reason: "hard_bounce",
      recipients: ["a@example.com", "b@example.com"],
    });
    if (verdict.kind === "record") {
      expect(verdict.occurredAt).toEqual(new Date("2026-07-01T00:00:00.000Z"));
    }
  });

  it("maps email.complained to complaint and normalizes a string recipient into an array", () => {
    expect(
      classifyResendEvent({ type: "email.complained", data: { to: "spam@example.com" } }),
    ).toMatchObject({ kind: "record", reason: "complaint", recipients: ["spam@example.com"] });
  });

  it("ignores Transient and Undetermined bounces, delivery_delayed and unknown types", () => {
    expect(
      classifyResendEvent({
        type: "email.bounced",
        data: { to: ["a@example.com"], bounce: { type: "Transient" } },
      }),
    ).toMatchObject({ kind: "ignore" });
    expect(
      classifyResendEvent({
        type: "email.bounced",
        data: { to: ["a@example.com"], bounce: { type: "Undetermined" } },
      }),
    ).toMatchObject({ kind: "ignore" });
    expect(classifyResendEvent({ type: "email.delivery_delayed", data: {} })).toMatchObject({
      kind: "ignore",
    });
    expect(classifyResendEvent({ type: "email.sent" })).toMatchObject({ kind: "ignore" });
  });

  it("maps email.failed to failure with only the provider reason enum and email_id", () => {
    expect(
      classifyResendEvent({
        type: "email.failed",
        data: { email_id: "re_123", failed: { reason: "reached_daily_quota" } },
      }),
    ).toEqual({ kind: "failure", reason: "reached_daily_quota", emailId: "re_123" });
  });

  it("returns failure with unknown reason for missing or malformed email.failed data", () => {
    expect(classifyResendEvent({ type: "email.failed" })).toMatchObject({
      kind: "failure",
      reason: "unknown",
    });
    expect(classifyResendEvent({ type: "email.failed", data: {} })).toMatchObject({
      kind: "failure",
      reason: "unknown",
    });
    expect(classifyResendEvent({ type: "email.failed", data: "garbage" })).toMatchObject({
      kind: "failure",
      reason: "unknown",
    });
    expect(
      classifyResendEvent({ type: "email.failed", data: { failed: { reason: 42 } } }),
    ).toMatchObject({ kind: "failure", reason: "unknown" });
  });

  it("acknowledges known events with missing fields as malformed without recording them", () => {
    expect(classifyResendEvent({ type: "email.complained" })).toMatchObject({ kind: "malformed" });
    expect(
      classifyResendEvent({ type: "email.bounced", data: { bounce: { type: "Permanent" } } }),
    ).toMatchObject({ kind: "malformed" });
    expect(classifyResendEvent({ type: "email.bounced", data: "garbage" })).toMatchObject({
      kind: "malformed",
    });
    expect(classifyResendEvent({ noType: true })).toMatchObject({ kind: "malformed" });
  });
});

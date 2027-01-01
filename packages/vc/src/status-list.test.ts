import fc from "fast-check";
import { SignJWT } from "jose";
import { describe, expect, it } from "vitest";
import {
  checkCredentialStatus,
  decodeStatusListBit,
  readStatusListBit,
  STATUS_LIST_RESPONSE_MAX_BYTES,
} from "./status-list";
import { createFixtureIssuer, encodeStatusList, unendingBody } from "./testing/fixtures";

/**
 * These tests hold the reader. verify.test.ts tests how `verifyCredential` turns the
 * answer into `credential_revoked`, `credential_suspended` or `status_unavailable`.
 */

const LIST_URL = "https://issuer.example.com/status/1";

describe("decodeStatusListBit", () => {
  it("reads the exact set bits at arbitrary indices and sizes (property)", () => {
    fc.assert(
      fc.property(
        fc
          .integer({ min: 1, max: 4096 })
          .chain((size) =>
            fc.tuple(
              fc.constant(size),
              fc.uniqueArray(fc.integer({ min: 0, max: size - 1 }), { maxLength: 32 }),
              fc.integer({ min: 0, max: size - 1 }),
            ),
          ),
        ([size, setBits, probe]) => {
          const encoded = encodeStatusList(size, setBits);
          return decodeStatusListBit(encoded, probe) === (setBits.includes(probe) ? 1 : 0);
        },
      ),
    );
  });

  it("is non-committal on garbage, negative and out-of-range indices", () => {
    expect(decodeStatusListBit("u-not-gzip", 0)).toBeUndefined();
    const encoded = encodeStatusList(16, [3]);
    expect(decodeStatusListBit(encoded, -1)).toBeUndefined();
    expect(decodeStatusListBit(encoded, 16)).toBeUndefined();
    expect(decodeStatusListBit(encoded, 1.5)).toBeUndefined();
  });

  it("accepts the encodedList with or without the multibase u prefix", () => {
    const encoded = encodeStatusList(8, [0]);
    expect(decodeStatusListBit(encoded, 0)).toBe(1);
    expect(decodeStatusListBit(encoded.slice(1), 0)).toBe(1);
  });

  it("the fixture encoder refuses a bit outside the list, at either end", () => {
    expect(() => encodeStatusList(8, [8])).toThrow(new RangeError("bit 8 outside size 8"));
    expect(() => encodeStatusList(8, [-1])).toThrow(new RangeError("bit -1 outside size 8"));
    expect(decodeStatusListBit(encodeStatusList(8, [7]), 7)).toBe(1);
  });
});

describe("readStatusListBit / checkCredentialStatus", () => {
  it("reads a clear and a set bit from a signed status list", async () => {
    const issuer = await createFixtureIssuer();
    await issuer.publishStatusList(LIST_URL, { purpose: "revocation", setBits: [7] });
    const ref = (index: number) =>
      ({ url: LIST_URL, statusListIndex: index, statusPurpose: "revocation" }) as const;
    expect(await readStatusListBit(ref(3), [issuer.jwk], { fetch: issuer.fetcher })).toEqual({
      ok: true,
      flagged: false,
    });
    expect(await readStatusListBit(ref(7), [issuer.jwk], { fetch: issuer.fetcher })).toEqual({
      ok: true,
      flagged: true,
    });
    // The standalone recheck arm resolves keys itself from the issuerRef.
    expect(
      await checkCredentialStatus(ref(7), issuer.issuerRef, { fetch: issuer.fetcher }),
    ).toEqual({ ok: true, flagged: true });
  });

  it("is non-committal when the list is unreachable, signed by a stranger, or purpose-mismatched", async () => {
    const issuer = await createFixtureIssuer();
    const stranger = await createFixtureIssuer({ host: "stranger.example.com" });
    const ref = { url: LIST_URL, statusListIndex: 0, statusPurpose: "revocation" } as const;

    // Unreachable (route never published).
    expect(await readStatusListBit(ref, [issuer.jwk], { fetch: issuer.fetcher })).toEqual({
      ok: false,
    });

    // Signed by a key outside the issuer's set.
    await stranger.publishStatusList("https://stranger.example.com/status/1", {
      purpose: "revocation",
      setBits: [0],
    });
    const strangerBody = await new Response(
      (await stranger.fetcher("https://stranger.example.com/status/1")).body,
    ).text();
    issuer.publishRaw(LIST_URL, strangerBody);
    expect(await readStatusListBit(ref, [issuer.jwk], { fetch: issuer.fetcher })).toEqual({
      ok: false,
    });

    // Purpose mismatch: a suspension list cannot answer a revocation ref.
    await issuer.publishStatusList(LIST_URL, { purpose: "suspension", setBits: [0] });
    expect(await readStatusListBit(ref, [issuer.jwk], { fetch: issuer.fetcher })).toEqual({
      ok: false,
    });

    // Guard-refused target: never fetched at all.
    const before = issuer.requests.length;
    expect(
      await readStatusListBit({ ...ref, url: "https://127.0.0.1/status/1" }, [issuer.jwk], {
        fetch: issuer.fetcher,
      }),
    ).toEqual({ ok: false });
    expect(issuer.requests.length).toBe(before);
  });

  it("reads a list of exactly the size cap, and is non-committal one byte over it", async () => {
    const issuer = await createFixtureIssuer();
    await issuer.publishStatusList(LIST_URL, { purpose: "revocation", setBits: [0] });
    const signed = await new Response((await issuer.fetcher(LIST_URL)).body).text();
    const ref = { url: LIST_URL, statusListIndex: 0, statusPurpose: "revocation" } as const;
    // The padding is trimmed before the signature is checked, so only the length differs.
    issuer.publishRaw(LIST_URL, signed.padEnd(STATUS_LIST_RESPONSE_MAX_BYTES, " "));
    expect(await readStatusListBit(ref, [issuer.jwk], { fetch: issuer.fetcher })).toEqual({
      ok: true,
      flagged: true,
    });
    issuer.publishRaw(LIST_URL, signed.padEnd(STATUS_LIST_RESPONSE_MAX_BYTES + 1, " "));
    expect(await readStatusListBit(ref, [issuer.jwk], { fetch: issuer.fetcher })).toEqual({
      ok: false,
    });
  });

  it("stops reading a list that passes the size cap; the recheck's arm gets the same answer", async () => {
    const issuer = await createFixtureIssuer();
    const { body, isCancelled } = unendingBody();
    issuer.publishRaw(LIST_URL, body);
    const ref = { url: LIST_URL, statusListIndex: 0, statusPurpose: "revocation" } as const;
    expect(await checkCredentialStatus(ref, issuer.issuerRef, { fetch: issuer.fetcher })).toEqual({
      ok: false,
    });
    expect(isCancelled()).toBe(true);
  });

  it("is non-committal when the list is signed with an algorithm outside the accepted set, even under a key that verifies it", async () => {
    const issuer = await createFixtureIssuer();
    const secret = new Uint8Array(32).fill(7);
    const hmacJwk = { kty: "oct", k: Buffer.from(secret).toString("base64url"), alg: "HS256" };
    const body = await new SignJWT({
      vc: {
        type: ["VerifiableCredential", "BitstringStatusListCredential"],
        credentialSubject: {
          type: "BitstringStatusList",
          statusPurpose: "revocation",
          encodedList: encodeStatusList(16, [0]),
        },
      },
    })
      .setProtectedHeader({ alg: "HS256" })
      .sign(secret);
    issuer.publishRaw(LIST_URL, body);
    expect(
      await readStatusListBit(
        { url: LIST_URL, statusListIndex: 0, statusPurpose: "revocation" },
        [hmacJwk],
        { fetch: issuer.fetcher },
      ),
    ).toEqual({ ok: false });
  });
});

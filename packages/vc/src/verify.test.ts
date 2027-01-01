import { describe, expect, it } from "vitest";
import { parseCredential } from "./parse";
import { createFixtureIssuer, type FixtureAlg, unendingBody } from "./testing/fixtures";
import { verifyCredential } from "./verify";

const LIST_URL = "https://issuer.example.com/status/1";

/** Corrupt the issuer-signed payload segment, keeping the JWS shape. */
function tamper(credential: string): string {
  const [jwt = "", ...rest] = credential.split("~");
  const [header = "", payload = "", signature = ""] = jwt.split(".");
  const decoded = JSON.parse(Buffer.from(payload, "base64url").toString("utf8")) as Record<
    string,
    unknown
  >;
  decoded.vct = "ForgedCredential";
  decoded.forged = true;
  const forged = `${header}.${Buffer.from(JSON.stringify(decoded)).toString("base64url")}.${signature}`;
  return rest.length > 0 ? [forged, ...rest].join("~") : forged;
}

describe("verifyCredential — happy paths", () => {
  for (const alg of ["ES256", "EdDSA"] satisfies FixtureAlg[]) {
    it(`verifies an SD-JWT VC signed with ${alg} against its did:web document`, async () => {
      const issuer = await createFixtureIssuer({ kind: "did-web", alg });
      const credential = await issuer.signSdJwtVc({
        credentialType: "UniversityDegreeCredential",
        claims: { degree: "Bachelor of Engineering", university: "Test University" },
      });
      const result = await verifyCredential(credential, { fetch: issuer.fetcher });
      expect(result.ok).toBe(true);
      if (result.ok) {
        expect(result.credential.format).toBe("sd-jwt-vc");
        expect(result.credential.issuerRef).toBe(issuer.issuerRef);
        expect(result.credential.credentialType).toBe("UniversityDegreeCredential");
        expect(result.credential.proofAlg).toBe(alg);
        expect(result.credential.credentialDigest).toMatch(/^[0-9a-f]{64}$/);
        expect(result.credential.credentialStatusRef).toBeNull();
      }
    });

    it(`verifies a VC-JWT signed with ${alg} against https issuer metadata`, async () => {
      const issuer = await createFixtureIssuer({ kind: "https", alg });
      const credential = await issuer.signVcJwt({ credentialType: "EmploymentCredential" });
      const result = await verifyCredential(credential, { fetch: issuer.fetcher });
      expect(result.ok).toBe(true);
      if (result.ok) {
        expect(result.credential.format).toBe("vc-jwt");
        expect(result.credential.issuerRef).toBe(issuer.issuerRef);
        expect(result.credential.credentialType).toBe("EmploymentCredential");
        expect(result.credential.proofAlg).toBe(alg);
      }
    });
  }
});

describe("verifyCredential — typed failures", () => {
  it("yields unsupported_format on garbage, empty, and non-JOSE input (never a throw)", async () => {
    const issuer = await createFixtureIssuer();
    for (const garbage of ["", "not a credential", "a.b", "{}", "🎫", "a.b.c.d.e"]) {
      const result = await verifyCredential(garbage, { fetch: issuer.fetcher });
      expect(result).toEqual({ ok: false, reason: "unsupported_format" });
    }
    // The national-qualification QR arm has no machine-readable verification surface yet, so a QR-like payload
    // produces the same typed outcome.
    expect(
      await verifyCredential("https://verify.digital.go.jp/qualification?code=XYZ", {
        fetch: issuer.fetcher,
      }),
    ).toEqual({ ok: false, reason: "unsupported_format" });
  });

  it("yields unsupported_format when the JOSE header does not decode or names no string alg (never a throw)", async () => {
    const issuer = await createFixtureIssuer({ kind: "https" });
    const [, payload = "", signature = ""] = (await issuer.signVcJwt()).split(".");
    const withHeader = (header: string) =>
      `${Buffer.from(header).toString("base64url")}.${payload}.${signature}`;
    for (const header of ["not json", '{"typ":"JWT"}', '{"alg":256}']) {
      expect(await verifyCredential(withHeader(header), { fetch: issuer.fetcher })).toEqual({
        ok: false,
        reason: "unsupported_format",
      });
    }
  });

  it("yields invalid_proof on a tampered payload (both formats)", async () => {
    const issuer = await createFixtureIssuer();
    const sdJwt = await issuer.signSdJwtVc();
    expect(await verifyCredential(tamper(sdJwt), { fetch: issuer.fetcher })).toEqual({
      ok: false,
      reason: "invalid_proof",
    });
    const httpsIssuer = await createFixtureIssuer({ kind: "https" });
    const vcJwt = await httpsIssuer.signVcJwt();
    expect(await verifyCredential(tamper(vcJwt), { fetch: httpsIssuer.fetcher })).toEqual({
      ok: false,
      reason: "invalid_proof",
    });
  });

  it("yields invalid_proof on a tampered disclosure and on a foreign disclosure", async () => {
    const issuer = await createFixtureIssuer();
    const credential = await issuer.signSdJwtVc({ claims: { degree: "Bachelor of Engineering" } });
    const [jwt = "", disclosure = ""] = credential.split("~");
    const forgedDisclosure = Buffer.from(JSON.stringify(["salt", "degree", "Doctorate"])).toString(
      "base64url",
    );
    expect(
      await verifyCredential(`${jwt}~${forgedDisclosure}~`, { fetch: issuer.fetcher }),
    ).toEqual({ ok: false, reason: "invalid_proof" });
    expect(
      await verifyCredential(`${jwt}~${disclosure}~${forgedDisclosure}~`, {
        fetch: issuer.fetcher,
      }),
    ).toEqual({ ok: false, reason: "invalid_proof" });
  });

  it("yields invalid_proof on an oversized key document and status_unavailable on an oversized list", async () => {
    const issuer = await createFixtureIssuer();
    const credential = await issuer.signSdJwtVc({
      status: { url: LIST_URL, index: 0, purpose: "revocation" },
    });
    issuer.publishRaw(LIST_URL, unendingBody().body);
    expect(await verifyCredential(credential, { fetch: issuer.fetcher })).toEqual({
      ok: false,
      reason: "status_unavailable",
    });
    issuer.publishRaw("https://issuer.example.com/.well-known/did.json", unendingBody().body);
    expect(await verifyCredential(credential, { fetch: issuer.fetcher })).toEqual({
      ok: false,
      reason: "invalid_proof",
    });
  });

  it("yields invalid_proof when the issuer's keys cannot be resolved or the alg is off-list", async () => {
    const issuer = await createFixtureIssuer();
    const credential = await issuer.signSdJwtVc();
    issuer.unpublish("https://issuer.example.com/.well-known/did.json");
    expect(await verifyCredential(credential, { fetch: issuer.fetcher })).toEqual({
      ok: false,
      reason: "invalid_proof",
    });

    // alg outside {ES256, EdDSA}: forge an HS256-shaped credential.
    const header = Buffer.from(JSON.stringify({ alg: "HS256" })).toString("base64url");
    const payload = Buffer.from(
      JSON.stringify({ iss: issuer.issuerRef, vc: { type: ["VerifiableCredential"] } }),
    ).toString("base64url");
    expect(await verifyCredential(`${header}.${payload}.c2ln`, { fetch: issuer.fetcher })).toEqual({
      ok: false,
      reason: "invalid_proof",
    });
  });

  it("yields credential_expired when the validity window excludes now (exp, nbf, validUntil)", async () => {
    const issuer = await createFixtureIssuer();
    const now = Math.floor(Date.now() / 1000);
    const expired = await issuer.signSdJwtVc({ exp: now - 3600 });
    expect(await verifyCredential(expired, { fetch: issuer.fetcher })).toEqual({
      ok: false,
      reason: "credential_expired",
    });
    const hourFromNow = now + 3600;
    const notYet = await issuer.signSdJwtVc({ nbf: hourFromNow });
    expect(await verifyCredential(notYet, { fetch: issuer.fetcher })).toEqual({
      ok: false,
      reason: "credential_expired",
    });
    // Injectable clock: valid today, checked in 2030.
    const fine = await issuer.signVcJwt({ exp: hourFromNow });
    expect(
      await verifyCredential(fine, {
        fetch: issuer.fetcher,
        now: () => new Date("2030-01-01T00:00:00Z"),
      }),
    ).toEqual({ ok: false, reason: "credential_expired" });
  });

  it("maps the status list bit: revoked / suspended / unavailable (fail-closed)", async () => {
    const issuer = await createFixtureIssuer();

    await issuer.publishStatusList(LIST_URL, { purpose: "revocation", setBits: [5] });
    const revoked = await issuer.signSdJwtVc({
      status: { url: LIST_URL, index: 5, purpose: "revocation" },
    });
    expect(await verifyCredential(revoked, { fetch: issuer.fetcher })).toEqual({
      ok: false,
      reason: "credential_revoked",
    });

    const clear = await issuer.signSdJwtVc({
      status: { url: LIST_URL, index: 6, purpose: "revocation" },
    });
    const cleared = await verifyCredential(clear, { fetch: issuer.fetcher });
    expect(cleared.ok).toBe(true);
    if (cleared.ok) {
      expect(cleared.credential.credentialStatusRef).toEqual({
        url: LIST_URL,
        statusListIndex: 6,
        statusPurpose: "revocation",
      });
    }

    const suspensionUrl = "https://issuer.example.com/status/suspension";
    await issuer.publishStatusList(suspensionUrl, { purpose: "suspension", setBits: [2] });
    const suspended = await issuer.signVcJwt({
      status: { url: suspensionUrl, index: 2, purpose: "suspension" },
    });
    expect(await verifyCredential(suspended, { fetch: issuer.fetcher })).toEqual({
      ok: false,
      reason: "credential_suspended",
    });

    issuer.unpublish(LIST_URL);
    expect(await verifyCredential(revoked, { fetch: issuer.fetcher })).toEqual({
      ok: false,
      reason: "status_unavailable",
    });
  });
});

describe("parseCredential — status entry fail-closed rules", () => {
  /** An unsigned SD-JWT-shaped credential with an arbitrary credentialStatus. */
  function credentialWithStatus(credentialStatus: unknown): string {
    const header = Buffer.from(JSON.stringify({ alg: "ES256" })).toString("base64url");
    const payload = Buffer.from(
      JSON.stringify({ iss: "did:web:issuer.example.com", vct: "X", credentialStatus }),
    ).toString("base64url");
    return `${header}.${payload}.c2ln~`;
  }

  const entry = (overrides: Record<string, unknown> = {}) => ({
    type: "BitstringStatusListEntry",
    statusPurpose: "revocation",
    statusListIndex: "5",
    statusListCredential: "https://issuer.example.com/status/1",
    ...overrides,
  });

  it("refuses more than one revocation/suspension entry (one bit is tracked, fail-closed)", () => {
    expect(
      parseCredential(credentialWithStatus([entry(), entry({ statusPurpose: "suspension" })])),
    ).toEqual({ ok: false, reason: "unsupported_format" });
    // A lone message-purpose sibling stays ignorable.
    const withMessage = parseCredential(
      credentialWithStatus([
        entry(),
        { type: "BitstringStatusListEntry", statusPurpose: "message" },
      ]),
    );
    expect(withMessage.ok).toBe(true);
    if (withMessage.ok) expect(withMessage.credential.credentialStatusRef?.statusListIndex).toBe(5);
  });

  it("refuses statusSize > 1 (a multi-bit position must not be read as a bit index)", () => {
    expect(parseCredential(credentialWithStatus(entry({ statusSize: 2 })))).toEqual({
      ok: false,
      reason: "unsupported_format",
    });
    expect(parseCredential(credentialWithStatus(entry({ statusSize: 1 }))).ok).toBe(true);
  });

  it("refuses non-decimal statusListIndex strings (Number()'s loose grammar must not pick a bit)", () => {
    for (const bad of ["", "1e2", "0x10", " 5", "-1"]) {
      expect(parseCredential(credentialWithStatus(entry({ statusListIndex: bad })))).toEqual({
        ok: false,
        reason: "unsupported_format",
      });
    }
  });
});

describe("parseCredential — the pre-gate stage", () => {
  it("extracts the issuerRef WITHOUT any fetch (the registry gate runs before the network)", async () => {
    const issuer = await createFixtureIssuer();
    const credential = await issuer.signSdJwtVc();
    const requestsBefore = issuer.requests.length;
    const parsed = parseCredential(credential);
    expect(parsed.ok).toBe(true);
    if (parsed.ok) expect(parsed.credential.issuerRef).toBe(issuer.issuerRef);
    expect(issuer.requests.length).toBe(requestsBefore);
  });
});

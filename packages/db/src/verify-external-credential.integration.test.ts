import {
  candidateProfileSchema,
  deriveClaimTrustLabel,
  PLATFORM_VERIFIER_SUBJECT_TOKEN,
  resolveClaimPath,
  resolveVerificationState,
  VC_VERIFIER_VERSION,
  vcEvidenceRefSchema,
  CANDIDATE_PROFILE_VERSION,
} from "@matchwire/schema";
import { createFixtureIssuer, type FixtureIssuer } from "@matchwire/vc/testing";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { organizations, orgMemberships, persons, verificationAnnotations } from "./schema";
import { createTestDb, first, type TestDb, truncateAll } from "./testing/harness";
import { upsertTrustedIssuer } from "./trusted-issuers";
import {
  listVerificationAnnotationsForPersons,
  VcVerificationRefusedError,
  verifyExternalCredential,
} from "./verification";

/**
 * Real-database coverage of `verifyExternalCredential`, the one promotion
 * choke point, with the network riding the fixture issuer's injected fetch.
 * Happy path + typed refusals, each with ZERO writes.
 */

const resume = candidateProfileSchema.parse({
  schemaVersion: CANDIDATE_PROFILE_VERSION,
  basics: { name: "Hana Credential" },
  work: [{ name: "ACME", position: "Engineer" }],
  certificates: [{ name: "IT Fundamentals" }],
});

let t: TestDb;
let organizationId: string;
let subjectToken: string;
let adminId: string;
let issuer: FixtureIssuer;

const context = () => ({ organizationId });

async function registerIssuer(trustLevel: "authoritative" | "trusted" = "authoritative") {
  await upsertTrustedIssuer(t.db, context(), {
    actorPersonId: adminId,
    issuerRef: issuer.issuerRef,
    displayName: "Fixture Issuer",
    trustLevel,
  });
}

async function expectRefusal(promise: Promise<unknown>, reason: string): Promise<void> {
  const error = await promise.then(
    () => undefined,
    (e: unknown) => e,
  );
  expect(error).toBeInstanceOf(VcVerificationRefusedError);
  expect((error as VcVerificationRefusedError).reason).toBe(reason);
}

async function annotationCount(): Promise<number> {
  return (await t.db.select().from(verificationAnnotations)).length;
}

function verify(credential: string, overrides: Record<string, unknown> = {}) {
  return verifyExternalCredential(
    t.db,
    context(),
    { personToken: subjectToken, claimPath: "/certificates/0", credential, ...overrides },
    { fetch: issuer.fetcher },
  );
}

beforeAll(async () => {
  t = await createTestDb();
});
afterAll(async () => {
  await t.drop();
});
beforeEach(async () => {
  await truncateAll(t.db);
  organizationId = first(
    await t.db.insert(organizations).values({ name: "owner organization" }).returning(),
  ).id;
  const subject = first(
    await t.db.insert(persons).values({ name: "Hana Credential", resume }).returning(),
  );
  subjectToken = subject.subjectToken;
  adminId = first(
    await t.db
      .insert(persons)
      .values({ name: "Admin", resume: { ...resume, basics: { name: "Admin" } } })
      .returning(),
  ).id;
  await t.db
    .insert(orgMemberships)
    .values({ organizationId: organizationId, personId: adminId, role: "admin" });
  issuer = await createFixtureIssuer({ kind: "did-web" });
});

describe("happy path", () => {
  it("appends exactly ONE verified/vc_reference row with the registry trust level and the strict evidence document", async () => {
    await registerIssuer("trusted");
    const credential = await issuer.signSdJwtVc({
      credentialType: "QualificationCredential",
      claims: { qualification: "IT Fundamentals" },
    });
    const annotation = await verify(credential);

    expect(annotation.state).toBe("verified");
    expect(annotation.method).toBe("vc_reference");
    // Registry-derived, NOT the static "unknown" method fallback.
    expect(annotation.issuerTrustLevel).toBe("trusted");
    expect(await annotationCount()).toBe(1);

    const evidence = vcEvidenceRefSchema.parse(annotation.evidenceRef);
    expect(evidence.kind).toBe("vc_reference");
    expect(evidence.format).toBe("sd-jwt-vc");
    expect(evidence.issuerRef).toBe(issuer.issuerRef);
    expect(evidence.credentialType).toBe("QualificationCredential");
    expect(evidence.verifierVersion).toBe(VC_VERIFIER_VERSION);
    expect(evidence.claimValueSnapshot).toEqual(resolveClaimPath(resume, "/certificates/0"));

    // Verify-and-discard: the digest matches the presented credential and
    // NO credential bytes reach storage — not in evidence, not anywhere.
    const { createHash } = await import("node:crypto");
    expect(evidence.credentialDigest).toBe(
      createHash("sha256").update(credential.trim()).digest("hex"),
    );
    const [rawRow] = await t.db.select().from(verificationAnnotations);
    expect(rawRow?.verifiedByToken).toBe(PLATFORM_VERIFIER_SUBJECT_TOKEN);
    expect(JSON.stringify(rawRow)).not.toContain(credential.split("~")[0]);

    // Round-trip: the row folds to `verified` through the shared verification path.
    const listed = await listVerificationAnnotationsForPersons(t.db, [subjectToken]);
    expect(listed).toHaveLength(1);
    const resolved = resolveVerificationState(listed).get("/certificates/0");
    expect(resolved?.state).toBe("verified");
    expect(
      deriveClaimTrustLabel("provided", resolved, resolveClaimPath(resume, "/certificates/0")),
    ).toBe("verified");
  });

  it("also promotes a VC-JWT from an https issuer at the authoritative level", async () => {
    issuer = await createFixtureIssuer({ kind: "https", alg: "EdDSA" });
    await registerIssuer("authoritative");
    const annotation = await verify(await issuer.signVcJwt());
    expect(annotation.issuerTrustLevel).toBe("authoritative");
    const evidence = vcEvidenceRefSchema.parse(annotation.evidenceRef);
    expect(evidence.format).toBe("vc-jwt");
    expect(evidence.proofAlg).toBe("EdDSA");
  });
});

describe("refusals — typed, ZERO writes", () => {
  it("returns person_not_found or claim_not_found without an existence oracle", async () => {
    await registerIssuer();
    const credential = await issuer.signSdJwtVc();
    await expectRefusal(
      verify(credential, { personToken: "99999999-9999-4999-8999-999999999999" }),
      "person_not_found",
    );
    await expectRefusal(verify(credential, { claimPath: "/certificates/9" }), "claim_not_found");
    expect(await annotationCount()).toBe(0);
  });

  it("unsupported_format on garbage input", async () => {
    await registerIssuer();
    await expectRefusal(verify("not a credential"), "unsupported_format");
    expect(await annotationCount()).toBe(0);
  });

  it("untrusted_issuer for an unregistered issuer — and NO network call was made", async () => {
    // Deliberately NOT registered: a cryptographically perfect credential.
    const credential = await issuer.signSdJwtVc();
    await expectRefusal(verify(credential), "untrusted_issuer");
    expect(issuer.requests).toHaveLength(0);
    expect(await annotationCount()).toBe(0);
  });

  it("untrusted_issuer when the issuer is de-registered DURING the network phase (TOCTOU re-gate)", async () => {
    await registerIssuer();
    const credential = await issuer.signSdJwtVc();
    // The admin de-registers while the engine is fetching keys.
    const racingFetch: typeof issuer.fetcher = async (url) => {
      const { removeTrustedIssuer } = await import("./trusted-issuers");
      await removeTrustedIssuer(t.db, context(), {
        actorPersonId: adminId,
        issuerRef: issuer.issuerRef,
      }).catch(() => undefined); // second fetch: already removed
      return issuer.fetcher(url);
    };
    await expectRefusal(
      verifyExternalCredential(
        t.db,
        context(),
        { personToken: subjectToken, claimPath: "/certificates/0", credential },
        { fetch: racingFetch },
      ),
      "untrusted_issuer",
    );
    expect(await annotationCount()).toBe(0);
  });

  it("stamps the registry's CURRENT level when it changes during the network phase", async () => {
    await registerIssuer("authoritative");
    const credential = await issuer.signSdJwtVc();
    const racingFetch: typeof issuer.fetcher = async (url) => {
      await upsertTrustedIssuer(t.db, context(), {
        actorPersonId: adminId,
        issuerRef: issuer.issuerRef,
        displayName: "Demoted",
        trustLevel: "trusted",
      });
      return issuer.fetcher(url);
    };
    const annotation = await verifyExternalCredential(
      t.db,
      context(),
      { personToken: subjectToken, claimPath: "/certificates/0", credential },
      { fetch: racingFetch },
    );
    expect(annotation.issuerTrustLevel).toBe("trusted");
  });

  it("refuses an expired credential with credential_expired and no annotation", async () => {
    await registerIssuer();
    const credential = await issuer.signSdJwtVc({ exp: Math.floor(Date.now() / 1000) - 3600 });
    await expectRefusal(verify(credential), "credential_expired");
    expect(await annotationCount()).toBe(0);
  });

  it("invalid_proof on a tampered credential", async () => {
    await registerIssuer();
    const credential = await issuer.signSdJwtVc();
    const [jwt = "", ...rest] = credential.split("~");
    const [header = "", payload = "", _sig = ""] = jwt.split(".");
    const tampered = [`${header}.${payload}.QkFEU0lH`, ...rest].join("~");
    await expectRefusal(verify(tampered), "invalid_proof");
    expect(await annotationCount()).toBe(0);
  });
});

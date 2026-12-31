import fc from "fast-check";
import { describe, expect, it } from "vitest";
import { candidateProfileSchema } from "./candidate";
import { claimPathSchema, resolveClaimPath } from "./claim-path";
import {
  issuerRefSchema,
  PLATFORM_VERIFIER_SUBJECT_TOKEN,
  registryTrustLevelSchema,
  trustedIssuerSchema,
  VC_VERIFIER_VERSION,
  vcEvidenceRefSchema,
  verifyExternalCredentialInputSchema,
  deriveClaimTrustLabel,
  listVerifiableClaims,
  recordVerificationInputSchema,
  type ResolvedVerificationState,
  resolveVerificationState,
  VERIFICATION_METHOD_TRUST_LEVEL,
  type VerificationAnnotation,
  verificationAnnotationSchema,
} from "./verification";
import { CANDIDATE_PROFILE_VERSION } from "./version";

/**
 * The pure verification logic uses a latest-wins fold with
 * permutation invariance (property test), the derived trust label's
 * snapshot-matching degradation, the locked verifiable-claim enumeration,
 * and the snapshot-matched-only verified count.
 */

const PERSON = "11111111-1111-4111-8111-111111111111";
const VERIFIER = "22222222-2222-4222-8222-222222222222";

/** An annotation `minutes` into the fold's timeline (distinct id per call). */
function annotation(
  claimPath: string,
  state: VerificationAnnotation["state"],
  minutes: number,
  overrides: Partial<VerificationAnnotation> = {},
): VerificationAnnotation {
  const at = new Date(Date.UTC(2026, 6, 1, 0, minutes));
  return {
    id: crypto.randomUUID(),
    personToken: PERSON,
    claimPath,
    state,
    method: "issuer_authoritative",
    verifiedAt: at,
    issuerTrustLevel: "authoritative",
    evidenceRef: { kind: "issuer_authoritative", claimValueSnapshot: `${claimPath}@${state}` },
    ...overrides,
  };
}

/** A full fixture profile: every verifiable section populated. */
const fullProfile = candidateProfileSchema.parse({
  schemaVersion: CANDIDATE_PROFILE_VERSION,
  basics: { name: "Taro Verify" },
  work: [
    { name: "ACME", position: "Engineer" },
    { name: "Globex", position: "Manager" },
  ],
  education: [{ institution: "University of Tokyo" }],
  skills: [{ name: "TypeScript" }, { name: "PostgreSQL" }],
  languages: [{ language: "ja", fluency: "fluent" }],
  certificates: [{ name: "Applied IT" }],
  awards: [{ title: "President Award" }],
  currentSalary: { currency: "JPY", amount: 8_000_000 },
});

describe("resolveVerificationState", () => {
  it("empty input → empty map", () => {
    expect(resolveVerificationState([]).size).toBe(0);
  });

  it("a single verified annotation resolves with its snapshot", () => {
    const a = annotation("/work/0", "verified", 0);
    const resolved = resolveVerificationState([a]);
    expect(resolved.size).toBe(1);
    expect(resolved.get("/work/0")).toMatchObject({
      state: "verified",
      method: "issuer_authoritative",
      issuerTrustLevel: "authoritative",
      claimValueSnapshot: "/work/0@verified",
    });
  });

  it("a later disputed supersedes an earlier verified (per claim path)", () => {
    const verified = annotation("/work/0", "verified", 0);
    const disputed = annotation("/work/0", "disputed", 5);
    const other = annotation("/skills/1", "verified", 1);
    const resolved = resolveVerificationState([verified, disputed, other]);
    expect(resolved.get("/work/0")?.state).toBe("disputed");
    expect(resolved.get("/skills/1")?.state).toBe("verified");
  });

  it("annotations without a snapshot resolve with claimValueSnapshot undefined", () => {
    const bare = annotation("/work/0", "verified", 0, { evidenceRef: null });
    expect(resolveVerificationState([bare]).get("/work/0")?.claimValueSnapshot).toBeUndefined();
  });

  it("throws when annotations span more than one person (misuse is loud)", () => {
    expect(() =>
      resolveVerificationState([
        annotation("/work/0", "verified", 0),
        annotation("/work/1", "verified", 1, { personToken: crypto.randomUUID() }),
      ]),
    ).toThrow(RangeError);
  });

  it("returns the read-only ResolvedVerificationState alias (no mutation surface)", () => {
    const resolved: ResolvedVerificationState = resolveVerificationState([
      annotation("/work/0", "verified", 0),
    ]);
    // Type-level only — never executed: ReadonlyMap exposes no mutators.
    void (() => {
      // @ts-expect-error — `.set` does not exist on ReadonlyMap
      resolved.set("/work/0", undefined);
    });
  });

  it("property: the fold is invariant under input permutation", () => {
    const paths = ["/work/0", "/work/1", "/skills/0", "/currentSalary"] as const;
    const states = ["verified", "disputed", "expired", "unverified"] as const;
    fc.assert(
      fc.property(
        fc
          .array(
            fc.record({
              path: fc.constantFrom(...paths),
              state: fc.constantFrom(...states),
              minutes: fc.integer({ min: 0, max: 10 }),
            }),
            { maxLength: 24 },
          )
          .map((entries) =>
            entries.map((entry, index) =>
              annotation(entry.path, entry.state, entry.minutes, {
                // Deterministic ids so tie-breaks are reproducible.
                id: `00000000-0000-4000-8000-${String(index).padStart(12, "0")}`,
              }),
            ),
          )
          .chain((annotations) =>
            fc
              .shuffledSubarray(annotations, {
                minLength: annotations.length,
                maxLength: annotations.length,
              })
              .map((shuffled) => ({ annotations, shuffled })),
          ),
        ({ annotations, shuffled }) => {
          const a = resolveVerificationState(annotations);
          const b = resolveVerificationState(shuffled);
          expect(Object.fromEntries(b)).toEqual(Object.fromEntries(a));
        },
      ),
    );
  });
});

describe("deriveClaimTrustLabel", () => {
  const entry = { name: "ACME", position: "Engineer", provenance: "provided" };
  const resolvedVerified = (snapshot: unknown) =>
    resolveVerificationState([
      annotation("/work/0", "verified", 0, {
        evidenceRef: { kind: "issuer_authoritative", claimValueSnapshot: snapshot },
      }),
    ]).get("/work/0");

  it("verified + matching snapshot → verified", () => {
    expect(deriveClaimTrustLabel("provided", resolvedVerified({ ...entry }), entry)).toBe(
      "verified",
    );
  });

  it("verified + mismatching snapshot → the provenance arm (honest degradation)", () => {
    const resolved = resolvedVerified({ ...entry, position: "Manager" });
    expect(deriveClaimTrustLabel("provided", resolved, entry)).toBe("self_reported");
    expect(deriveClaimTrustLabel("observed", resolved, entry)).toBe("observed");
    expect(deriveClaimTrustLabel("inferred", resolved, entry)).toBe("inferred");
  });

  it("disputed and expired win regardless of snapshot", () => {
    for (const state of ["disputed", "expired"] as const) {
      const resolved = resolveVerificationState([
        annotation("/work/0", state, 0, {
          evidenceRef: { kind: "issuer_authoritative", claimValueSnapshot: { ...entry } },
        }),
      ]).get("/work/0");
      expect(deriveClaimTrustLabel("provided", resolved, entry)).toBe(state);
      expect(deriveClaimTrustLabel("provided", resolved, { different: true })).toBe(state);
    }
  });

  it("no annotation → the provenance arm for all three provenance values", () => {
    expect(deriveClaimTrustLabel("provided", undefined, entry)).toBe("self_reported");
    expect(deriveClaimTrustLabel("observed", undefined, entry)).toBe("observed");
    expect(deriveClaimTrustLabel("inferred", undefined, entry)).toBe("inferred");
  });
});

describe("listVerifiableClaims", () => {
  it("over a full fixture returns exactly the locked sections' entry paths + /currentSalary", () => {
    const claims = listVerifiableClaims(fullProfile);
    expect(claims).toEqual([
      { claimPath: "/work/0", section: "work", position: "Engineer", employer: "ACME" },
      { claimPath: "/work/1", section: "work", position: "Manager", employer: "Globex" },
      { claimPath: "/education/0", section: "education", value: "University of Tokyo" },
      { claimPath: "/skills/0", section: "skills", value: "TypeScript" },
      { claimPath: "/skills/1", section: "skills", value: "PostgreSQL" },
      { claimPath: "/certificates/0", section: "certificates", value: "Applied IT" },
      { claimPath: "/languages/0", section: "languages", value: "ja" },
      { claimPath: "/awards/0", section: "awards", value: "President Award" },
      { claimPath: "/currentSalary", section: "currentSalary" },
    ]);
  });

  it("every path passes claimPathSchema and resolves via resolveClaimPath", () => {
    for (const claim of listVerifiableClaims(fullProfile)) {
      expect(claimPathSchema.safeParse(claim.claimPath).success).toBe(true);
      expect(resolveClaimPath(fullProfile, claim.claimPath)).toBeDefined();
    }
  });

  it("empty sections yield no paths", () => {
    const minimal = candidateProfileSchema.parse({
      schemaVersion: CANDIDATE_PROFILE_VERSION,
      basics: { name: "Hana Empty" },
      work: [],
    });
    expect(listVerifiableClaims(minimal)).toEqual([]);
  });
});

describe("VERIFICATION_METHOD_TRUST_LEVEL", () => {
  it("locks the method → trust-level derivation", () => {
    expect(VERIFICATION_METHOD_TRUST_LEVEL).toEqual({
      issuer_authoritative: "authoritative",
      document_review: "asserted",
      vc_reference: "unknown",
    });
  });
});

describe("boundary schemas", () => {
  it("verificationAnnotationSchema round-trips a row shape and rejects unknown keys", () => {
    const a = annotation("/work/0", "verified", 0);
    expect(verificationAnnotationSchema.parse(a)).toEqual(a);
    expect(verificationAnnotationSchema.safeParse({ ...a, extra: 1 }).success).toBe(false);
  });

  it("recordVerificationInputSchema rejects unverified as an input state", () => {
    const base = {
      personToken: PERSON,
      claimPath: "/work/0",
      verifiedByToken: VERIFIER,
    };
    expect(recordVerificationInputSchema.safeParse({ ...base, state: "verified" }).success).toBe(
      true,
    );
    expect(recordVerificationInputSchema.safeParse({ ...base, state: "unverified" }).success).toBe(
      false,
    );
  });
});

/**
 * These tests lock the trust-registry and platform-verifier contract shapes.
 * Behavior (registry gating,
 * promotion, recheck) is proven in `@matchwire/vc` and `@matchwire/db`.
 */
describe("external VC contracts", () => {
  const evidence = {
    kind: "vc_reference",
    format: "sd-jwt-vc",
    issuerRef: "did:web:issuer.example.com",
    credentialType: "UniversityDegreeCredential",
    proofAlg: "ES256",
    credentialDigest: "a".repeat(64),
    credentialStatusRef: {
      url: "https://issuer.example.com/status/1",
      statusListIndex: 42,
      statusPurpose: "revocation",
    },
    verifierVersion: VC_VERIFIER_VERSION,
    claimValueSnapshot: { name: "ACME", position: "Engineer" },
  };

  it("vcEvidenceRefSchema parses the platform writer's document and stays strict", () => {
    expect(vcEvidenceRefSchema.parse(evidence)).toEqual(evidence);
    expect(
      vcEvidenceRefSchema.safeParse({ ...evidence, credentialSubject: { name: "PII" } }).success,
    ).toBe(false);
    expect(vcEvidenceRefSchema.safeParse({ ...evidence, credentialStatusRef: null }).success).toBe(
      true,
    );
    // Digest is sha256 hex — never a credential body.
    expect(
      vcEvidenceRefSchema.safeParse({ ...evidence, credentialDigest: "eyJhbGciOi..." }).success,
    ).toBe(false);
  });

  it("keeps vcEvidenceRefSchema an additive superset containing the fold's claimValueSnapshot", () => {
    const winner = verificationAnnotationSchema.parse({
      id: "33333333-3333-4333-8333-333333333333",
      personToken: PERSON,
      claimPath: "/work/0",
      state: "verified",
      method: "vc_reference",
      verifiedAt: new Date("2026-07-01T00:00:00Z"),
      issuerTrustLevel: "authoritative",
      evidenceRef: evidence,
    });
    const resolved = resolveVerificationState([winner]).get("/work/0");
    expect(resolved?.claimValueSnapshot).toEqual(evidence.claimValueSnapshot);
    expect(resolved?.issuerTrustLevel).toBe("authoritative");
  });

  it("issuerRefSchema accepts did:web and https, rejects everything else", () => {
    expect(issuerRefSchema.safeParse("did:web:issuer.example.com").success).toBe(true);
    expect(issuerRefSchema.safeParse("https://issuer.example.com").success).toBe(true);
    expect(issuerRefSchema.safeParse("http://issuer.example.com").success).toBe(false);
    expect(issuerRefSchema.safeParse("did:key:z6MkhaXgBZD").success).toBe(false);
    expect(issuerRefSchema.safeParse("").success).toBe(false);
  });

  it("registryTrustLevelSchema grants only authoritative/trusted (asserted/unknown stay non-registry)", () => {
    expect(registryTrustLevelSchema.safeParse("authoritative").success).toBe(true);
    expect(registryTrustLevelSchema.safeParse("trusted").success).toBe(true);
    expect(registryTrustLevelSchema.safeParse("asserted").success).toBe(false);
    expect(registryTrustLevelSchema.safeParse("unknown").success).toBe(false);
  });

  it("trustedIssuerSchema is strict and the platform sentinel is the locked nil UUID", () => {
    const entry = {
      id: "44444444-4444-4444-8444-444444444444",
      issuerRef: "https://issuer.example.com",
      displayName: "Issuer",
      trustLevel: "trusted",
      createdAt: new Date(),
    };
    expect(trustedIssuerSchema.parse(entry)).toEqual(entry);
    expect(trustedIssuerSchema.safeParse({ ...entry, organizationId: "leak" }).success).toBe(false);
    expect(PLATFORM_VERIFIER_SUBJECT_TOKEN).toBe("00000000-0000-0000-0000-000000000000");
  });

  it("verifyExternalCredentialInputSchema is strict; the credential is required and non-empty", () => {
    const base = { personToken: PERSON, claimPath: "/work/0", credential: "eyJ..." };
    expect(verifyExternalCredentialInputSchema.safeParse(base).success).toBe(true);
    expect(
      verifyExternalCredentialInputSchema.safeParse({ ...base, actorToken: VERIFIER }).success,
    ).toBe(true);
    expect(verifyExternalCredentialInputSchema.safeParse({ ...base, credential: "" }).success).toBe(
      false,
    );
    expect(
      verifyExternalCredentialInputSchema.safeParse({ ...base, state: "verified" }).success,
    ).toBe(false);
  });
});

import {
  candidateProfileSchema,
  resolveVerificationState,
  CANDIDATE_PROFILE_VERSION,
} from "@matchwire/schema";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { organizations, orgMemberships, persons, verificationAnnotations } from "./schema";
import { createTestDb, first, type TestDb, truncateAll } from "./testing/harness";
import {
  listVerificationAnnotationsForPersons,
  recordVerification,
  VerificationRefusedError,
} from "./verification";

/**
 * Real-database coverage of the verification choke points per ADR-0056. The
 * capture-layer tests prove the append-only trigger itself; this suite proves
 * supersession as two rows plus the fold's winner.
 */

const resume = candidateProfileSchema.parse({
  schemaVersion: CANDIDATE_PROFILE_VERSION,
  basics: { name: "Taro Verify" },
  work: [{ name: "ACME", position: "Engineer" }],
  skills: [{ name: "TypeScript" }],
  currentSalary: { currency: "JPY", amount: 8_000_000 },
});

async function expectRefusal(promise: Promise<unknown>, reason: string): Promise<void> {
  const error = await promise.then(
    () => undefined,
    (e: unknown) => e,
  );
  expect(error).toBeInstanceOf(VerificationRefusedError);
  expect((error as VerificationRefusedError).reason).toBe(reason);
}

let t: TestDb;
let organizationId: string;
let subjectToken: string;
let verifierToken: string;

const context = () => ({ organizationId });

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
    await t.db.insert(persons).values({ name: "Taro Verify", resume }).returning(),
  );
  subjectToken = subject.subjectToken;
  const verifier = first(
    await t.db
      .insert(persons)
      .values({ name: "HR Member", resume: { ...resume, basics: { name: "HR Member" } } })
      .returning(),
  );
  verifierToken = verifier.subjectToken;
  await t.db
    .insert(orgMemberships)
    .values({ organizationId: organizationId, personId: verifier.id, role: "member" });
});

function verifyInput(overrides: Partial<Parameters<typeof recordVerification>[2]> = {}) {
  return {
    personToken: subjectToken,
    claimPath: "/work/0",
    state: "verified" as const,
    verifiedByToken: verifierToken,
    ...overrides,
  };
}

async function annotationRows() {
  return await t.db.select().from(verificationAnnotations);
}

describe("recordVerification happy path", () => {
  it("inserts one row with server-derived facts + the claim value snapshot, and round-trips", async () => {
    const before = Date.now();
    const result = await recordVerification(t.db, context(), verifyInput());
    const after = Date.now();

    const rows = await annotationRows();
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({
      id: result.id,
      // The reconciliation is an observed human act.
      provenance: "observed",
      personToken: subjectToken,
      claimPath: "/work/0",
      state: "verified",
      method: "issuer_authoritative",
      verifiedByToken: verifierToken,
      // Derived from the method, never caller-supplied.
      issuerTrustLevel: "authoritative",
    });
    // verified_at / occurred_at are server-fixed (the client never supplies time).
    expect(rows[0]?.verifiedAt.getTime()).toBeGreaterThanOrEqual(before - 1000);
    expect(rows[0]?.verifiedAt.getTime()).toBeLessThanOrEqual(after + 1000);
    expect(rows[0]?.occurredAt.getTime()).toBe(rows[0]?.verifiedAt.getTime());
    // The snapshot is the PARSED claim value (provenance default applied).
    expect(rows[0]?.evidenceRef).toEqual({
      kind: "issuer_authoritative",
      claimValueSnapshot: resume.work?.[0],
    });

    const listed = await listVerificationAnnotationsForPersons(t.db, [subjectToken]);
    expect(listed).toHaveLength(1);
    expect(listed[0]).toEqual(result);
  });
});

describe("recordVerification refusals (each with zero writes)", () => {
  it("unknown person token → person_not_found", async () => {
    await expectRefusal(
      recordVerification(t.db, context(), verifyInput({ personToken: crypto.randomUUID() })),
      "person_not_found",
    );
    expect(await annotationRows()).toHaveLength(0);
  });

  it("verifier = subject → self_verification", async () => {
    await expectRefusal(
      recordVerification(t.db, context(), verifyInput({ verifiedByToken: subjectToken })),
      "self_verification",
    );
    expect(await annotationRows()).toHaveLength(0);
  });

  it("verifier without org membership → not_org_member (unknown verifier token too)", async () => {
    const outsider = first(
      await t.db
        .insert(persons)
        .values({ name: "Outsider", resume: { ...resume, basics: { name: "Outsider" } } })
        .returning(),
    );
    await expectRefusal(
      recordVerification(t.db, context(), verifyInput({ verifiedByToken: outsider.subjectToken })),
      "not_org_member",
    );
    await expectRefusal(
      recordVerification(t.db, context(), verifyInput({ verifiedByToken: crypto.randomUUID() })),
      "not_org_member",
    );
    expect(await annotationRows()).toHaveLength(0);
  });

  it("unresolvable claim path → claim_not_found", async () => {
    await expectRefusal(
      recordVerification(t.db, context(), verifyInput({ claimPath: "/work/9" })),
      "claim_not_found",
    );
    await expectRefusal(
      recordVerification(t.db, context(), verifyInput({ claimPath: "/desiredSalary" })),
      "claim_not_found",
    );
    expect(await annotationRows()).toHaveLength(0);
  });
});

describe("append-only supersession", () => {
  it("verify then dispute the same claim → two rows exist, the fold returns disputed", async () => {
    await recordVerification(t.db, context(), verifyInput());
    await recordVerification(t.db, context(), verifyInput({ state: "disputed" }));

    expect(await annotationRows()).toHaveLength(2);
    const listed = await listVerificationAnnotationsForPersons(t.db, [subjectToken]);
    expect(listed).toHaveLength(2);
    // Ordered by the fold's total order: verified first, disputed last.
    expect(listed.map((a) => a.state)).toEqual(["verified", "disputed"]);
    const resolved = resolveVerificationState(listed);
    expect(resolved.get("/work/0")?.state).toBe("disputed");
  });
});

describe("global annotation reads", () => {
  it("reads a person's annotations by subject token alone (no organization context)", async () => {
    await recordVerification(t.db, context(), verifyInput());
    const listed = await listVerificationAnnotationsForPersons(t.db, [subjectToken]);
    expect(listed).toHaveLength(1);
  });

  it("empty token input reads nothing", async () => {
    expect(await listVerificationAnnotationsForPersons(t.db, [])).toEqual([]);
  });
});

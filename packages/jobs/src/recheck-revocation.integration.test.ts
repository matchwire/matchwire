import {
  organizations,
  orgMemberships,
  persons,
  recordVerification,
  upsertTrustedIssuer,
  verificationAnnotations,
  verifyExternalCredential,
} from "@matchwire/db";
import { createTestDb, first, type TestDb, truncateAll } from "@matchwire/db/testing";
import {
  candidateProfileSchema,
  resolveVerificationState,
  CANDIDATE_PROFILE_VERSION,
} from "@matchwire/schema";
import { createFixtureIssuer, type FixtureIssuer } from "@matchwire/vc/testing";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { recheckRevocation } from "./recheck-revocation";

/**
 * The `verification:recheck_revocation` task runs
 * against a real database — a flipped status bit appends ONE `expired` row
 * (the fold degrades), reruns append nothing, an unreachable status list
 * changes nothing, and non-vc / already-expired winners are skipped.
 */

const resume = candidateProfileSchema.parse({
  schemaVersion: CANDIDATE_PROFILE_VERSION,
  basics: { name: "Hana Credential" },
  certificates: [{ name: "IT Fundamentals" }],
  skills: [{ name: "TypeScript" }],
});

const LIST_URL = "https://issuer.example.com/status/1";
const CLAIM = "/certificates/0";

let t: TestDb;
let organizationId: string;
let subjectToken: string;
let verifierToken: string;
let issuer: FixtureIssuer;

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
    await t.db.insert(persons).values({ name: "Hana Credential", resume }).returning(),
  );
  subjectToken = subject.subjectToken;
  const admin = first(
    await t.db
      .insert(persons)
      .values({ name: "Admin", resume: { ...resume, basics: { name: "Admin" } } })
      .returning(),
  );
  verifierToken = admin.subjectToken;
  await t.db
    .insert(orgMemberships)
    .values({ organizationId: organizationId, personId: admin.id, role: "admin" });

  issuer = await createFixtureIssuer();
  await upsertTrustedIssuer(t.db, context(), {
    actorPersonId: admin.id,
    issuerRef: issuer.issuerRef,
    displayName: "Fixture Issuer",
    trustLevel: "authoritative",
  });
});

/** Promote one credential with a status entry at `index` (bit currently clear). */
async function promote(index: number, claimPath = CLAIM) {
  await issuer.publishStatusList(LIST_URL, { purpose: "revocation", setBits: [] });
  const credential = await issuer.signSdJwtVc({
    status: { url: LIST_URL, index, purpose: "revocation" },
  });
  return await verifyExternalCredential(
    t.db,
    context(),
    { personToken: subjectToken, claimPath, credential },
    { fetch: issuer.fetcher },
  );
}

async function allRows() {
  return await t.db.select().from(verificationAnnotations);
}

async function winnerState(claimPath = CLAIM) {
  const rows = await allRows();
  const parsed = rows.map((row) => ({
    id: row.id,
    personToken: row.personToken,
    claimPath: row.claimPath,
    state: row.state,
    method: row.method,
    verifiedAt: row.verifiedAt,
    issuerTrustLevel: row.issuerTrustLevel,
    evidenceRef: row.evidenceRef ?? null,
  }));
  // biome-ignore lint/suspicious/noExplicitAny: test-side refold of raw rows.
  return resolveVerificationState(parsed as any).get(claimPath)?.state;
}

describe("recheckRevocation", () => {
  it("appends ONE expired row when the status bit flips; the fold degrades; a rerun appends nothing", async () => {
    await promote(7);
    expect(await winnerState()).toBe("verified");

    // The issuer revokes: bit 7 flips.
    await issuer.publishStatusList(LIST_URL, { purpose: "revocation", setBits: [7] });
    await recheckRevocation(t.db, { fetch: issuer.fetcher });

    const rows = await allRows();
    expect(rows).toHaveLength(2);
    expect(await winnerState()).toBe("expired");

    // Idempotent: the expired winner is skipped structurally.
    await recheckRevocation(t.db, { fetch: issuer.fetcher });
    expect(await allRows()).toHaveLength(2);
  });

  it("leaves earned state untouched when the status list is unreachable", async () => {
    await promote(3);
    issuer.unpublish(LIST_URL);
    await recheckRevocation(t.db, { fetch: issuer.fetcher });
    expect(await allRows()).toHaveLength(1);
    expect(await winnerState()).toBe("verified");
  });

  it("skips non-vc winners and clear bits", async () => {
    // A human-verified (issuer_authoritative) claim never hits the network.
    await recordVerification(t.db, context(), {
      personToken: subjectToken,
      claimPath: "/skills/0",
      state: "verified",
      verifiedByToken: verifierToken,
    });
    // A vc winner whose bit stays clear.
    await promote(5);

    const requestsBefore = issuer.requests.length;
    await recheckRevocation(t.db, { fetch: issuer.fetcher });
    expect(await allRows()).toHaveLength(2);
    expect(await winnerState("/skills/0")).toBe("verified");
    expect(await winnerState(CLAIM)).toBe("verified");
    // The scan fetched only for the vc winner (keys + status list).
    expect(issuer.requests.length).toBeGreaterThan(requestsBefore);
  });
});

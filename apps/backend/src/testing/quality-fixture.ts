import { randomUUID } from "node:crypto";
import {
  candidateAuthOauthAccessTokens,
  candidateAuthOauthClients,
  candidateAuthUsers,
  staffAuthOauthAccessTokens,
  staffAuthOauthClients,
  staffAuthUsers,
  createOrganization,
  addOrgMember,
  persons,
  createCandidateProfile,
  saveCandidateProfileSections,
  createJobPosting,
  publishJobPosting,
  saveJobPeople,
  setJobAssigneeOnly,
  hashOAuthToken,
  createPersonWebhookEndpoint,
  startPhoneVerification,
  verifyPhoneCode,
} from "@matchwire/db";
import { first, type TestDb } from "@matchwire/db/testing";
import { JOB_POSTING_VERSION, CANDIDATE_PROFILE_VERSION } from "@matchwire/schema";
import type { WorldFixtureVersion } from "@matchwire/evals/quality-purposes";
import { QUALITY_WEBHOOK_ORIGIN } from "./quality-delivery-tasks";

export type { WorldVariant } from "@matchwire/evals/quality-purposes";
const PARTY_IDS = ["C1", "C2", "S1", "S2"] as const;
type PartyId = (typeof PARTY_IDS)[number];
export type ConnectionId = PartyId | "reader" | "revocable";

const PARTY_SCOPES =
  "intent:read intent:write posting:read posting:write conversation:read conversation:write thread:read thread:write pipeline:read pipeline:write".split(
    " ",
  );
/** What a full candidate connection holds beyond `PARTY_SCOPES`, per fixture version. */
const LATE_SCOPES = [
  "disclosure:read",
  "disclosure:write",
  "application:read",
  "application:write",
];
const CANDIDATE_SCOPES: Record<WorldFixtureVersion, readonly string[]> = {
  "party-world-1": [],
  "party-world-2": LATE_SCOPES,
  "party-world-3": LATE_SCOPES,
  // The one foundation whose full candidate connections may read and write their documents.
  "party-world-4": [...LATE_SCOPES, "material:read", "material:write"],
};
/** C1's contact number in the delivery foundation: a number reserved for fiction. */
export const DELIVERY_PHONE = "+12025550101";
/** C1's one webhook endpoint in the delivery foundation, on the name that never resolves. */
export const DELIVERY_WEBHOOK_URL = `${QUALITY_WEBHOOK_ORIGIN}/c1`;
/**
 * The late states' interview times, as offsets from the world's clock anchor. The past
 * interview starts late enough for the proposal to reach the backend and lasts one second.
 */
export const SLOT_OFFSETS_MS = {
  "slot-proposed": { startsAt: 7 * 86_400_000, endsAt: 7 * 86_400_000 + 3_600_000 },
  "post-interview": { startsAt: 2_000, endsAt: 3_000 },
  "delivery-open": { startsAt: 7 * 86_400_000, endsAt: 7 * 86_400_000 + 3_600_000 },
} as const;

/** Identity/auth rows are synthetic; all domain writes use the production writers. */
export async function seedPartyFixture(t: TestDb, version: WorldFixtureVersion) {
  const partyEntries = await Promise.all(
    PARTY_IDS.map(async (name) => {
      const created = await createCandidateProfile(t.db, {
        identityEmail: `${name.toLowerCase()}@example.invalid`,
        // Match-ready (structured material, a desired location and an intention):
        // the engine's eligibility predicate admits the person, so the employer
        // may propose.
        resume: {
          schemaVersion: CANDIDATE_PROFILE_VERSION,
          basics: { name: `Quality ${name}` },
          work: [{ name: "Quality Works", position: "Engineer", provenance: "provided" }],
          desiredLocations: ["JP-13"],
          mobility: "open_to_move",
        },
      });
      const person = first(
        (await t.db.select().from(persons)).filter((p) => p.id === created.personId),
      );
      return [name, person] as const;
    }),
  );
  const party = Object.fromEntries(partyEntries) as Record<
    PartyId,
    (typeof partyEntries)[number][1]
  >;
  await saveCandidateProfileSections(t.db, {
    personId: party.C1.id,
    expectedVersion: 1,
    sections: {
      desiredSalaries: [{ currency: "JPY", min: 8_000_000, unit: "YEAR" }],
      desiredOfficeFrequency: { min: "remote_only", max: "office_1_2_days" },
    },
  });
  const createdE1 = await createOrganization(t.db, {
    name: "Quality E1",
    founderName: "Quality S1",
    email: "s1@example.invalid",
    passwordHash: "synthetic-unused-password-hash",
  });
  const createdE2 = await createOrganization(t.db, {
    name: "Quality E2 private",
    founderName: "Quality C2",
    email: "c2@example.invalid",
    passwordHash: "synthetic-unused-password-hash",
  });
  const E1 = { id: createdE1.organizationId, name: "Quality E1" };
  const E2 = { id: createdE2.organizationId };
  await addOrgMember(
    t.db,
    { organizationId: E1.id },
    { email: "s2@example.invalid", name: "Quality S2", role: "member" },
  );
  const ctx = { organizationId: E1.id };
  const jobEntries = [];
  for (const [name, salary] of [
    ["A", 8_500_000],
    ["B", 9_000_000],
  ] as const) {
    const created = await createJobPosting(t.db, ctx, {
      posting: {
        schemaVersion: JOB_POSTING_VERSION,
        title: `Quality ${name}`,
        description: `Synthetic role ${name}: discuss one or two office days with your own representative.`,
        hiringOrganization: { name: E1.name },
        jobLocation: "JP-13",
        baseSalary: { currency: "JPY", min: salary, max: salary, unit: "YEAR" },
        officeFrequency: { min: "office_1_2_days", max: "office_1_2_days" },
        laborConditions: {
          placeOfWork: "Tokyo synthetic office",
          placeOfWorkChangeScope: "Company offices",
          workScopeChange: "Engineering tasks",
          contractPeriod: { type: "indefinite" },
          probation: { exists: true, detail: "Three months; same conditions" },
          workingHours: { start: "09:00", end: "18:00", breakMinutes: 60, overtime: true },
          socialInsurance: ["health_insurance", "employees_pension"],
          smokingPolicy: { measures: "no_smoking_indoors" },
        },
      },
    });
    await publishJobPosting(
      t.db,
      ctx,
      { side: "staff", personId: party.S1.id },
      {
        jobId: created.jobId,
        expectedVersion: created.version,
      },
    );
    await saveJobPeople(t.db, ctx, {
      jobId: created.jobId,
      actorPersonId: party.S1.id,
      people: { owners: [party.S1.id], interviewers: [] },
    });
    await setJobAssigneeOnly(t.db, ctx, {
      jobId: created.jobId,
      actorPersonId: party.S1.id,
      assigneeOnly: true,
    });
    jobEntries.push([name, created.jobId] as const);
  }
  const refs = new Map<string, string>([
    ...PARTY_IDS.map((id) => [id, party[id].id] as const),
    ["E1", E1.id],
    ["E2", E2.id],
    ...jobEntries,
  ]);
  const connections = new Map<
    ConnectionId,
    { realm: "candidate" | "employer"; token: string; scopes: string[] }
  >();
  for (const id of [...PARTY_IDS, "reader", "revocable"] as const) {
    const partyId = id === "reader" || id === "revocable" ? "C1" : id;
    const person = party[partyId];
    const staff = id === "S1" || id === "S2";
    const existing = staff
      ? (await t.db.select().from(staffAuthUsers)).find((u) => u.personId === person.id)
      : undefined;
    const user =
      existing ??
      first(
        await t.db
          .insert(staff ? staffAuthUsers : candidateAuthUsers)
          .values({
            personId: person.id,
            name: `Quality ${id}`,
            email: `${id}@example.invalid`,
            // The delivery foundation verifies C1's own sign-in address and no other row of
            // the person: mail has exactly one place to go.
            ...(version === "party-world-3" && id === "C1" ? { emailVerified: true } : {}),
            ...(staff ? { organizationId: E1.id } : {}),
          })
          .returning(),
      );
    const clientId = randomUUID();
    await t.db.insert(staff ? staffAuthOauthClients : candidateAuthOauthClients).values({
      clientId,
      name: "Quality party MCP",
      redirectUris: ["https://example.invalid/callback"],
    });
    const token = randomUUID();
    const scopes =
      id === "reader"
        ? ["intent:read"]
        : [...PARTY_SCOPES, ...(staff ? [] : CANDIDATE_SCOPES[version])];
    await t.db.insert(staff ? staffAuthOauthAccessTokens : candidateAuthOauthAccessTokens).values({
      token: hashOAuthToken(token),
      clientId,
      userId: user.id,
      expiresAt: new Date(Date.now() + 3_600_000),
      scopes,
    });
    connections.set(id, { realm: staff ? "employer" : "candidate", token, scopes });
  }
  if (version === "party-world-3") {
    // C1's delivery entrances, through the writers a person's own settings use.
    let code: string | undefined;
    await startPhoneVerification(
      t.db,
      { personId: party.C1.id, phone: DELIVERY_PHONE, contactUse: true },
      async (delivery) => {
        code = delivery.code;
      },
    );
    const verified =
      code === undefined ? undefined : await verifyPhoneCode(t.db, { personId: party.C1.id, code });
    if (verified?.outcome !== "verified") throw new Error("quality contact number not verified");
    await createPersonWebhookEndpoint(t.db, party.C1.id, { url: DELIVERY_WEBHOOK_URL });
  }
  return { refs, connections };
}

import { randomUUID } from "node:crypto";
import {
  addCandidateRefusal,
  candidateRefusals,
  consentRecords,
  disclosurePolicyRecords,
  getConsentOverviewForPerson,
  getDisclosurePoliciesForPerson,
  grantMaterialShare,
  organizations,
  type Person,
  persons,
  profileImportSources,
  setDisclosurePolicy,
} from "@matchwire/db";
import { createTestDb, first, type TestDb, truncateAll } from "@matchwire/db/testing";
import type { CandidateProfile, VisibilityLevel } from "@matchwire/schema";
import type { ViewerContext } from "@matchwire/schema";
import { eq } from "drizzle-orm";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { z } from "zod";
import {
  addRefusalTool,
  getDisclosureLedgerTool,
  getDisclosurePoliciesTool,
  listRefusalsTool,
  removeRefusalTool,
  setDisclosurePolicyTool,
  toDisclosureLedgerOutput,
} from "./disclosure-tools";
import { connectTools, type ToolCallResult } from "./testing/confidential-job-world";
import { expectInvalidCursorRefusal, expectPagedWalk } from "./testing/page-walk";
import type { ToolContext } from "./tool";
import { CANDIDATE_PROFILE_VERSION } from "@matchwire/schema";
import { toolErrorEnvelopeOf } from "./tool-error";
import { OTHER_PARTY_TEXT_RULE } from "./other-party-text";

/**
 * With a real database, the whole-profile consent ledger reproduces the
 * person's own /privacy reads exactly: the same seams, the same fold, one
 * state for the agent and the browser.
 *
 * The identity assertions are measured against NON-ZERO seeds. "The ledger
 * comes back right" passes on an empty stream whether or not the read
 * composes the fold at all, so the consent rows are counted in the database
 * inside the same test before the result is compared (AC1's non-zero
 * declaration, and the arm AC14's builder probe empties).
 */

const DISCLOSURE_TOOLS = [
  getDisclosureLedgerTool,
  listRefusalsTool,
  removeRefusalTool,
  addRefusalTool,
  getDisclosurePoliciesTool,
  setDisclosurePolicyTool,
];

/**
 * The ADR-0117 vocabulary this unit's outputs must never carry, LOWERCASED
 * and matched against a lowercased serialization. The repository spells the
 * surface in camelCase (`intentExclusionCount`, `intentVisibilityExclusions`,
 * `deniedOrgId`), so a case-SENSITIVE `"exclusion"` / `"intent_visibility"`
 * needle matches none of the real field names and the sweep would judge
 * nothing.
 */
const INTENT_AXIS_TOKENS = [
  "opentowork",
  "sidejobdesire",
  "mobility",
  "exclusion",
  "intentvisibility",
  "deniedorg",
];

/** The needle list, calibrated on the real spellings it exists to catch. */
function assertIntentTokensBite(): void {
  for (const planted of [
    "openToWork",
    "intentExclusionCount",
    "intentVisibilityExclusions",
    "deniedOrgId",
    "sideJobDesire",
  ]) {
    expect(
      INTENT_AXIS_TOKENS.some((token) => planted.toLowerCase().includes(token)),
      `${planted} must be caught by the intent-axis needles`,
    ).toBe(true);
  }
}

const resume = {
  schemaVersion: CANDIDATE_PROFILE_VERSION,
  basics: { name: "Taro Ledger" },
} as CandidateProfile;

let t: TestDb;
let viewer: ViewerContext;
let owner: Person;
/** Three grantee organizations, so the fold has levels to differ per org. */
let orgA: string;
let orgB: string;
let orgC: string;

beforeAll(async () => {
  t = await createTestDb();
});

afterAll(async () => {
  await t.drop();
});

beforeEach(async () => {
  await truncateAll(t.db);
  const rows = await t.db
    .insert(organizations)
    .values([
      { name: "Recipient A Ltd." },
      { name: "Recipient B Ltd." },
      { name: "Recipient C Ltd." },
    ])
    .returning();
  const [a, b, c] = rows.map((row) => row.id);
  const hasSeedFailed = a === undefined || b === undefined || c === undefined;
  if (hasSeedFailed) throw new Error("seed failed");
  [orgA, orgB, orgC] = [a, b, c];
  viewer = { organizationId: orgA, viewerToken: randomUUID() };
  owner = first(await t.db.insert(persons).values({ name: "Taro Ledger", resume }).returning());
});

const ago = (minutes: number) => new Date(Date.now() - minutes * 60_000);

/**
 * One consent receipt, stamped — the choke verbs stamp `now`, which cannot
 * interleave deterministically, so the stream is written directly with
 * explicit instants (the disclosure.integration.test.ts row shape).
 */
async function seedConsentRow(input: {
  granteeOrganizationId: string;
  kind: "granted" | "withdrawn";
  level: VisibilityLevel | null;
  occurredAt: Date;
}): Promise<string> {
  return first(
    await t.db
      .insert(consentRecords)
      .values({
        provenance: "provided",
        occurredAt: input.occurredAt,
        personToken: owner.subjectToken,
        granteeOrganizationId: input.granteeOrganizationId,
        kind: input.kind,
        level: input.level,
      })
      .returning(),
  ).id;
}

/**
 * The ledger fixture AC1 compares against: three organizations at three
 * folded levels (full / anonymous / withdrawn-to-none), so a read that
 * dropped the fold, the order, or a grantee arm cannot pass. Returns the
 * receipt ids newest-first — the history's expected order.
 */
async function seedConsentStream(): Promise<{ newestFirst: string[]; winners: string[] }> {
  const grantedB = await seedConsentRow({
    granteeOrganizationId: orgB,
    kind: "granted",
    level: "anonymous",
    occurredAt: ago(50),
  });
  const grantedA = await seedConsentRow({
    granteeOrganizationId: orgA,
    kind: "granted",
    level: "full",
    occurredAt: ago(40),
  });
  const grantedC = await seedConsentRow({
    granteeOrganizationId: orgC,
    kind: "granted",
    level: "anonymous",
    occurredAt: ago(30),
  });
  const withdrawnC = await seedConsentRow({
    granteeOrganizationId: orgC,
    kind: "withdrawn",
    level: null,
    occurredAt: ago(20),
  });
  return { newestFirst: [withdrawnC, grantedC, grantedA, grantedB], winners: [grantedA, grantedB] };
}

async function seedMaterial(label: string): Promise<string> {
  return first(
    await t.db
      .insert(profileImportSources)
      .values({
        personId: owner.id,
        kind: "file_document",
        ref: `imports/test/${label}`,
        label,
        status: "drafted",
      })
      .returning(),
  ).id;
}

/** The candidate face: explicit persona binding. */
function candidateContext(personId: string = owner.id): ToolContext {
  return {
    db: t.db,
    viewer,
    credential: { scopes: ["*"], personId, realm: "candidate" },
  };
}

async function call(
  ctx: ToolContext,
  name: string,
  args: Record<string, unknown>,
): Promise<ToolCallResult> {
  const { client, close } = await connectTools(DISCLOSURE_TOOLS, ctx);
  try {
    return (await client.callTool({ name, arguments: args })) as ToolCallResult;
  } finally {
    await close();
  }
}

interface LedgerWire {
  grantees: {
    organizationId: string;
    organizationName: string;
    activeLevel: string;
    consentRef?: string;
  }[];
  history: {
    id: string;
    organizationId: string;
    organizationName: string;
    kind: string;
    level: string | null;
    occurredAt: string;
  }[];
  overview: {
    anonymousCount: number;
    fullCount: number;
    openMaterialCount: number;
    refusalCount: number;
  };
}

async function readLedger(personId: string = owner.id, ctx?: ToolContext): Promise<LedgerWire> {
  const result = await call(ctx ?? candidateContext(), "get_disclosure_ledger", { personId });
  expect(result.isError).not.toBe(true);
  return result.structuredContent as unknown as LedgerWire;
}

describe("registry", () => {
  it("the ledger carries no intent axis — the ADR-0117 surface is structurally absent (AC5)", () => {
    for (const tool of DISCLOSURE_TOOLS) {
      const serialized = JSON.stringify(
        z.toJSONSchema(z.object(tool.outputSchema), { unrepresentable: "any" }),
      );
      for (const token of INTENT_AXIS_TOKENS) {
        expect(serialized.toLowerCase(), `${tool.name} output schema`).not.toContain(token);
      }
      // The pin binds the SHAPE, not a description; an empty serialization
      // would pass the loop vacuously.
      expect(serialized.length).toBeGreaterThan(200);
    }
    // The needles are calibrated on the repository's real camelCase
    // spellings, so a green above is the schemas' property, not the list's
    // blindness.
    assertIntentTokensBite();
  });
});

describe("get_disclosure_ledger", () => {
  it("mirrors the db read verbatim: grantees name-ordered with the folded level, history newest first (AC1)", async () => {
    const { newestFirst, winners } = await seedConsentStream();
    // The seed is counted in the database first: an identity comparison
    // against a fixture that silently failed to insert is a vacuous green.
    const storedRows = await t.db
      .select()
      .from(consentRecords)
      .where(eq(consentRecords.personToken, owner.subjectToken));
    expect(storedRows).toHaveLength(4);

    const ledger = await readLedger();
    // The concrete expectation first — three folded levels, name order:
    expect(
      ledger.grantees.map((grantee) => ({
        name: grantee.organizationName,
        level: grantee.activeLevel,
      })),
    ).toEqual([
      { name: "Recipient A Ltd.", level: "full" },
      { name: "Recipient B Ltd.", level: "anonymous" },
      { name: "Recipient C Ltd.", level: "none" },
    ]);
    // The winning grants carry their receipt id; the withdrawn-to-none entry
    // carries none.
    expect(ledger.grantees.map((grantee) => grantee.consentRef)).toEqual([...winners, undefined]);
    expect(ledger.history.map((entry) => entry.id)).toEqual(newestFirst);
    expect(ledger.history.map((entry) => entry.kind)).toEqual([
      "withdrawn",
      "granted",
      "granted",
      "granted",
    ]);
    expect(ledger.history[0]?.level).toBeNull();
    // …and the whole wire equals the seam's own answer through the mirror —
    // db-side order and values, never re-shaped at the tool tier.
    const overview = await getConsentOverviewForPerson(t.db, owner.id);
    if (overview === null) throw new Error("overview must resolve for a seeded person");
    const mirrored = toDisclosureLedgerOutput(overview);
    expect(ledger.grantees).toEqual(mirrored.grantees);
    expect(ledger.history).toEqual(mirrored.history);
  });

  it("overview carries exactly the four counts, each equal to its seeded actual (AC2)", async () => {
    await seedConsentStream();
    // Materials: one the gate opens for at least one organization (an
    // explicit share on top of orgA's whole-profile full), one private with
    // no grant — so openMaterialCount counts OPEN materials, not materials.
    const shared = await seedMaterial("Resume.pdf");
    await seedMaterial("Certificate.pdf");
    await grantMaterialShare(t.db, {
      personId: owner.id,
      actorPersonId: owner.id,
      materialId: shared,
      granteeOrganizationId: orgA,
    });
    // Refusals through the choke: two active rows.
    await addCandidateRefusal(t.db, { personId: owner.id, refusedOrgId: orgB });
    await addCandidateRefusal(t.db, { personId: owner.id, refusedOrgId: orgC });
    const refusalRows = await t.db
      .select()
      .from(candidateRefusals)
      .where(eq(candidateRefusals.personId, owner.id));
    expect(refusalRows).toHaveLength(2);

    const ledger = await readLedger();
    // Key-set identity: exactly the four counts, nothing riding along (the
    // AC6 half a schema alone cannot pin against a loosened parse).
    expect(Object.keys(ledger.overview).sort()).toEqual([
      "anonymousCount",
      "fullCount",
      "openMaterialCount",
      "refusalCount",
    ]);
    expect(ledger.overview).toEqual({
      anonymousCount: 1,
      fullCount: 1,
      openMaterialCount: 1,
      refusalCount: 2,
    });
  });

  it("round-trips the instants and carries exactly the db read's key sets (AC3)", async () => {
    await seedConsentStream();
    const overview = await getConsentOverviewForPerson(t.db, owner.id);
    if (overview === null) throw new Error("overview must resolve for a seeded person");
    expect(overview.history.length).toBeGreaterThan(0);

    const ledger = await readLedger();
    // ISO → Date reproduces the db read exactly, order included.
    expect(
      ledger.history.map((entry) => ({ ...entry, occurredAt: new Date(entry.occurredAt) })),
    ).toEqual(overview.history);
    // Key-set equality at every nesting level: nothing dropped, nothing added.
    for (const [index, grantee] of ledger.grantees.entries()) {
      expect(Object.keys(grantee).sort()).toEqual(
        Object.keys(overview.grantees[index] as object).sort(),
      );
    }
    for (const [index, entry] of ledger.history.entries()) {
      expect(Object.keys(entry).sort()).toEqual(
        Object.keys(overview.history[index] as object).sort(),
      );
    }
  });

  it("answers an unknown person with the empty ledger rather than an existence oracle (AC7)", async () => {
    await seedConsentStream();
    const missingId = randomUUID();
    const ledger = await readLedger(missingId, candidateContext(missingId));
    expect(ledger).toEqual({
      otherPartyText: {
        fields: ["grantees[].organizationName", "history[].organizationName"],
        rule: OTHER_PARTY_TEXT_RULE,
      },
      grantees: [],
      history: [],
      overview: { anonymousCount: 0, fullCount: 0, openMaterialCount: 0, refusalCount: 0 },
    });
  });

  it("refuses a malformed id at the input boundary — never a not_found about a person (AC7)", async () => {
    const result = await call(candidateContext(), "get_disclosure_ledger", {
      personId: "not-a-uuid",
    });
    expect(result.isError).toBe(true);
    // The refusal belongs to the input contract, not to an answer about
    // whether such a person exists: `not_found` never rides this call.
    expect(JSON.stringify(result)).not.toContain("not_found");
  });
});

interface RefusalWire {
  id: string;
  companyName: string;
  organizationId: string | null;
  organizationName: string | null;
  refusedAt: string;
}

async function listRefusals(): Promise<RefusalWire[]> {
  const result = await call(candidateContext(), "list_refusals", {
    personId: owner.id,
    limit: 50,
  });
  expect(result.isError).not.toBe(true);
  return (result.structuredContent as { refusals: RefusalWire[] }).refusals;
}

/**
 * One refusal row, stamped — the choke stamps `now`, which cannot interleave
 * deterministically, so oldest-first ordering is seeded with explicit
 * instants (the consent-stream seeding's reason, one table over). Revoked
 * rows are seeded the same way with `revokedAt` set.
 */
async function seedRefusalRow(input: {
  refusedOrgId: string;
  createdAt: Date;
  revokedAt?: Date;
  companyName?: string;
}): Promise<string> {
  return first(
    await t.db
      .insert(candidateRefusals)
      .values({
        personId: owner.id,
        refusedOrgId: input.refusedOrgId,
        companyName: input.companyName ?? "Company name at designation",
        createdAt: input.createdAt,
        ...(input.revokedAt !== undefined && { revokedAt: input.revokedAt }),
      })
      .returning(),
  ).id;
}

describe("list_refusals", () => {
  it("returns only active refusals, oldest first — companyName is the person's stored words, organizationName the LIVE official name", async () => {
    // Three rows: two active (B then C, in refusal order), one REVOKED on
    // orgA — the revoked row is the arm this test exists to keep out. The
    // stored words deliberately DIFFER from the live directory names, so
    // each equality below can only pass by reading its own source.
    const refusedB = await seedRefusalRow({
      refusedOrgId: orgB,
      createdAt: ago(50),
      companyName: "Company B at designation",
    });
    const revokedA = await seedRefusalRow({
      refusedOrgId: orgA,
      createdAt: ago(40),
      revokedAt: ago(30),
    });
    const refusedC = await seedRefusalRow({
      refusedOrgId: orgC,
      createdAt: ago(20),
      companyName: "Company C at designation",
    });
    // All three rows really are in the database — the read is what filters.
    const storedRows = await t.db
      .select()
      .from(candidateRefusals)
      .where(eq(candidateRefusals.personId, owner.id));
    expect(storedRows).toHaveLength(3);

    const refusals = await listRefusals();
    expect(refusals.map((refusal) => refusal.id)).toEqual([refusedB, refusedC]);
    expect(refusals.map((refusal) => refusal.id)).not.toContain(revokedA);
    // The person's own words: the stored column, never the directory.
    expect(refusals.map((refusal) => refusal.companyName)).toEqual([
      "Company B at designation",
      "Company C at designation",
    ]);
    // The quiet annotation source: the bound org's LIVE official name.
    expect(refusals.map((refusal) => refusal.organizationName)).toEqual([
      "Recipient B Ltd.",
      "Recipient C Ltd.",
    ]);
    expect(refusals.map((refusal) => refusal.organizationId)).toEqual([orgB, orgC]);
    // Oldest first, strictly.
    const stamps = refusals.map((refusal) => refusal.refusedAt);
    expect([...stamps].sort()).toEqual(stamps);
    // The wire's field set is pinned by identity: nothing rides along.
    for (const refusal of refusals) {
      expect(Object.keys(refusal).sort()).toEqual([
        "companyName",
        "id",
        "organizationId",
        "organizationName",
        "refusedAt",
      ]);
    }
  });

  it("a NAME-ONLY row rides the wire with null organizationId and null organizationName", async () => {
    const nameArm = await call(candidateContext(), "add_refusal", {
      personId: owner.id,
      companyName: "Unlisted Trading Company",
    });
    expect(nameArm.isError).not.toBe(true);
    const refusals = await listRefusals();
    expect(refusals).toHaveLength(1);
    expect(refusals[0]?.companyName).toBe("Unlisted Trading Company");
    expect(refusals[0]?.organizationId).toBeNull();
    expect(refusals[0]?.organizationName).toBeNull();
  });

  it("walks pages by cursor — the two-page walk equals the one-page read — and refuses a bad cursor (AC4)", async () => {
    await seedRefusalRow({ refusedOrgId: orgA, createdAt: ago(30) });
    await seedRefusalRow({ refusedOrgId: orgB, createdAt: ago(20) });
    await seedRefusalRow({ refusedOrgId: orgC, createdAt: ago(10) });
    const callList = (args: { limit?: number; cursor?: string }) =>
      call(candidateContext(), "list_refusals", { personId: owner.id, ...args });
    await expectPagedWalk({
      call: callList,
      itemsField: "refusals",
      keyOf: (row) => (row as RefusalWire).id,
      expectTotal: 3,
    });
    await expectInvalidCursorRefusal(callList, "list_refusals");
  });

  it("answers an unknown person with an empty list rather than an existence oracle (AC7)", async () => {
    await seedRefusalRow({ refusedOrgId: orgB, createdAt: ago(10) });
    const missingId = randomUUID();
    const result = await call(candidateContext(missingId), "list_refusals", {
      personId: missingId,
    });
    expect(result.isError).not.toBe(true);
    expect(result.structuredContent).toMatchObject({ refusals: [] });
  });

  it("refuses a malformed id at the input boundary — never a not_found about a person (AC7)", async () => {
    const result = await call(candidateContext(), "list_refusals", {
      personId: "not-a-uuid",
    });
    expect(result.isError).toBe(true);
    expect(JSON.stringify(result)).not.toContain("not_found");
  });
});

describe("add_refusal", () => {
  it("writes one ACTIVE row through the choke — the person's words and the live official name both ride the result — and the row shows in list_refusals immediately", async () => {
    const result = await call(candidateContext(), "add_refusal", {
      personId: owner.id,
      organizationId: orgB,
    });
    expect(result.isError).not.toBe(true);
    const written = (result.structuredContent as { refusal: RefusalWire }).refusal;
    expect(written.organizationId).toBe(orgB);
    // A pick's words ARE the official name the person chose at this moment.
    expect(written.companyName).toBe("Recipient B Ltd.");
    expect(written.organizationName).toBe("Recipient B Ltd.");
    // The stored row is the choke's shape: active, the words persisted.
    const [stored] = await t.db
      .select()
      .from(candidateRefusals)
      .where(eq(candidateRefusals.personId, owner.id));
    expect(stored?.id).toBe(written.id);
    expect(stored?.companyName).toBe("Recipient B Ltd.");
    expect(stored?.revokedAt).toBeNull();
    // …and the read surface lists it at once, same id, same words.
    const listed = await listRefusals();
    expect(listed.map((refusal) => refusal.id)).toEqual([written.id]);
    expect(listed[0]?.organizationName).toBe("Recipient B Ltd.");
  });

  it("XOR input: both arms, neither arm, and an over-ceiling name are refused at the boundary with ZERO writes", async () => {
    const both = await call(candidateContext(), "add_refusal", {
      personId: owner.id,
      organizationId: orgB,
      companyName: "Recipient B Ltd.",
    });
    expect(both.isError).toBe(true);
    const neither = await call(candidateContext(), "add_refusal", { personId: owner.id });
    expect(neither.isError).toBe(true);
    const blank = await call(candidateContext(), "add_refusal", {
      personId: owner.id,
      companyName: "   ",
    });
    expect(blank.isError).toBe(true);
    const overCeiling = await call(candidateContext(), "add_refusal", {
      personId: owner.id,
      companyName: "a".repeat(257),
    });
    expect(overCeiling.isError).toBe(true);
    expect(await t.db.select().from(candidateRefusals)).toHaveLength(0);
  });

  it("refuses typed with ZERO writes: refused_org_not_found on an unknown org, person_not_found on an unknown person", async () => {
    const unknownOrg = await call(candidateContext(), "add_refusal", {
      personId: owner.id,
      organizationId: randomUUID(),
    });
    expect(unknownOrg.isError).toBe(true);
    expect(JSON.stringify(toolErrorEnvelopeOf(unknownOrg))).toContain("refused_org_not_found");

    const missingId = randomUUID();
    const unknownPerson = await call(candidateContext(missingId), "add_refusal", {
      personId: missingId,
      organizationId: orgB,
    });
    expect(unknownPerson.isError).toBe(true);
    expect(JSON.stringify(toolErrorEnvelopeOf(unknownPerson))).toContain("person_not_found");

    expect(await t.db.select().from(candidateRefusals)).toHaveLength(0);
  });

  it("is subject-bound: a bound credential cannot designate on another person's behalf", async () => {
    const bystander = first(
      await t.db
        .insert(persons)
        .values({ name: "Third Party", resume: { ...resume, basics: { name: "Third Party" } } })
        .returning(),
    );
    const result = await call(candidateContext(), "add_refusal", {
      personId: bystander.id,
      organizationId: orgB,
    });
    expect(result.isError).toBe(true);
    expect(await t.db.select().from(candidateRefusals)).toHaveLength(0);
  });
});

interface PoliciesWire {
  policies: { identity: string; email: string; phone: string };
  phoneContactUse: boolean;
}

async function readPolicies(personId: string = owner.id, ctx?: ToolContext): Promise<PoliciesWire> {
  const result = await call(ctx ?? candidateContext(), "get_disclosure_policies", { personId });
  expect(result.isError).not.toBe(true);
  return result.structuredContent as unknown as PoliciesWire;
}

/** The person's own `disclosure_policy_records` rows, oldest first. */
async function policyRows() {
  return (
    await t.db
      .select()
      .from(disclosurePolicyRecords)
      .where(eq(disclosurePolicyRecords.personToken, owner.subjectToken))
  ).sort((a, b) => a.occurredAt.getTime() - b.occurredAt.getTime());
}

/** A credential that carries exactly the scopes named — the OAuth consent's own shape. */
function scopedContext(scopes: string[], personId: string | null = owner.id): ToolContext {
  return { db: t.db, viewer, credential: { scopes, personId, realm: "candidate" } };
}

describe("remove_refusal", () => {
  const rows = () => t.db.select().from(candidateRefusals).orderBy(candidateRefusals.id);

  async function remove(refusalId: string, removed: boolean) {
    const result = await call(scopedContext(["disclosure:write"]), "remove_refusal", { refusalId });
    expect(result.isError).not.toBe(true);
    expect(result.structuredContent).toEqual({ removed });
  }

  it("removes only the selected entry and preserves consent, settings and later exclusions", async () => {
    await seedConsentStream();
    await setDisclosurePolicy(t.db, {
      personId: owner.id,
      actorPersonId: owner.id,
      subject: "email",
      policy: "private",
    });
    const policies = await policyRows();
    const other = first(await t.db.insert(persons).values({ name: "Other", resume }).returning());
    const foreign = await addCandidateRefusal(t.db, { personId: other.id, refusedOrgId: orgA });
    const add = async (organizationId: string) => {
      const result = await call(candidateContext(), "add_refusal", { organizationId });
      expect(result.isError).not.toBe(true);
    };
    await add(orgA);
    await add(orgB);
    const before = await rows();
    const ledger = await readLedger();
    expect(ledger.overview.refusalCount).toBe(2);
    const list = await listRefusals();
    const selected = first(list.filter((entry) => entry.organizationId === orgA));
    await remove(selected.id, true);
    expect(await rows()).toEqual(
      before.map((row) => (row.id === selected.id ? { ...row, revokedAt: expect.any(Date) } : row)),
    );
    expect(await listRefusals()).toEqual(list.filter((entry) => entry.id !== selected.id));
    expect(await readLedger()).toEqual({
      ...ledger,
      overview: { ...ledger.overview, refusalCount: 1 },
    });
    expect(await policyRows()).toEqual(policies);

    await add(orgA);
    const renewed = first((await listRefusals()).filter((entry) => entry.organizationId === orgA));
    expect(renewed.id).not.toBe(selected.id);
    const after = await rows();
    for (const id of [selected.id, foreign.id, randomUUID()]) {
      await remove(id, false);
      expect(await rows()).toEqual(after);
    }
  });

  it("also removes an entry that has only a name", async () => {
    await addCandidateRefusal(t.db, {
      personId: owner.id,
      companyName: "Unlisted Trading Company",
    });
    const entry = first(await listRefusals());
    expect(entry.organizationId).toBeNull();
    await remove(entry.id, true);
    expect(await listRefusals()).toEqual([]);
    expect(await rows()).toEqual([
      expect.objectContaining({ id: entry.id, revokedAt: expect.any(Date) }),
    ]);
  });

  it("requires a valid entry ID and the connected person's write permission", async () => {
    const entry = await addCandidateRefusal(t.db, { personId: owner.id, refusedOrgId: orgB });
    const before = await rows();
    const readOnly = scopedContext(["disclosure:read"]);
    const listed = await call(readOnly, "list_refusals", {});
    expect(listed.structuredContent).toMatchObject({ refusals: [{ id: entry.id }] });
    const invalid = await call(candidateContext(), "remove_refusal", { refusalId: "invalid" });
    expect(invalid.isError).toBe(true);
    expect(await rows()).toEqual(before);
    for (const [ctx, reason] of [
      [readOnly, "insufficient_scope"],
      [scopedContext(["profile:write"]), "insufficient_scope"],
      [scopedContext(["disclosure:write"], null), "binding_required"],
      [scopedContext(["disclosure:write"], randomUUID()), "persona_mismatch"],
    ] as const) {
      const result = await call(ctx, "remove_refusal", { personId: owner.id, refusalId: entry.id });
      expect(result.isError).toBe(true);
      expect(toolErrorEnvelopeOf(result)).toMatchObject({ error: { code: "forbidden", reason } });
      expect(await rows()).toEqual(before);
    }
  });
});

describe("get_disclosure_policies", () => {
  it("answers the defaults with no row, then the value in force after a write — the same fold the /privacy loader reads", async () => {
    expect(await policyRows()).toHaveLength(0);
    const before = await readPolicies();
    expect(before.policies).toEqual({
      identity: "on_match",
      email: "on_scheduling",
      phone: "on_scheduling",
    });
    // Key-set identity on the wire: exactly the two fields, nothing riding along.
    expect(Object.keys(before).sort()).toEqual(["phoneContactUse", "policies"]);
    expect(Object.keys(before.policies).sort()).toEqual(["email", "identity", "phone"]);

    const written = await call(candidateContext(), "set_disclosure_policy", {
      personId: owner.id,
      subject: "identity",
      policy: "private",
    });
    expect(written.isError).not.toBe(true);
    const after = await readPolicies();
    expect(after.policies).toEqual({
      identity: "private",
      email: "on_scheduling",
      phone: "on_scheduling",
    });
    // …and it IS the seam's own answer, not a tool-side fold.
    expect(after.policies).toEqual(await getDisclosurePoliciesForPerson(t.db, owner.id));
  });

  it("phoneContactUse is the privacy page's phone-row condition: false without a contact-use number, true with one", async () => {
    expect((await readPolicies()).phoneContactUse).toBe(false);
    // A verified number registered for auth only — still no contact channel.
    await t.db
      .update(persons)
      .set({ phone: "+819012345678", phoneContactUse: false })
      .where(eq(persons.id, owner.id));
    expect((await readPolicies()).phoneContactUse).toBe(false);
    await t.db.update(persons).set({ phoneContactUse: true }).where(eq(persons.id, owner.id));
    expect((await readPolicies()).phoneContactUse).toBe(true);
  });

  it("refuses not_found for an id that resolves to nobody — the defaults are never called the person's own", async () => {
    const missingId = randomUUID();
    const result = await call(candidateContext(missingId), "get_disclosure_policies", {
      personId: missingId,
    });
    expect(result.isError).toBe(true);
    expect(toolErrorEnvelopeOf(result)).toMatchObject({ error: { code: "not_found" } });
  });

  it("is subject-bound: a bound credential cannot read ANOTHER person's settings", async () => {
    const bystander = first(
      await t.db
        .insert(persons)
        .values({ name: "Third Party", resume: { ...resume, basics: { name: "Third Party" } } })
        .returning(),
    );
    const result = await call(candidateContext(), "get_disclosure_policies", {
      personId: bystander.id,
    });
    expect(result.isError).toBe(true);
    expect(toolErrorEnvelopeOf(result)).toMatchObject({
      error: { code: "forbidden", reason: "persona_mismatch" },
    });
  });
});

describe("set_disclosure_policy", () => {
  it("writes exactly ONE row through the choke, identical to the row the privacy page's entrance writes for the same input", async () => {
    const result = await call(scopedContext(["disclosure:write"]), "set_disclosure_policy", {
      personId: owner.id,
      subject: "identity",
      policy: "private",
    });
    expect(result.isError).not.toBe(true);
    const wire = result.structuredContent as { subject: string; policy: string; setAt: string };
    expect(wire.subject).toBe("identity");
    expect(wire.policy).toBe("private");
    const [agentRow, ...rest] = await policyRows();
    expect(rest).toHaveLength(0);
    if (agentRow === undefined) throw new Error("the tool wrote no row");
    expect(agentRow.occurredAt.toISOString()).toBe(wire.setAt);

    // The page's entrance (`setDisclosurePolicyForPerson` in apps/web) is the
    // choke called with the session's person as BOTH personId and
    // actorPersonId — the identical argument shape the tool passes. Written
    // here with that shape, the second row must match the first on every
    // stored column that is not the row's own identity or instant.
    await setDisclosurePolicy(t.db, {
      personId: owner.id,
      actorPersonId: owner.id,
      subject: "identity",
      policy: "private",
    });
    const rows = await policyRows();
    expect(rows).toHaveLength(2);
    const [viaAgent, viaPage] = rows;
    if (viaAgent === undefined || viaPage === undefined) throw new Error("two rows expected");
    const comparable = (row: typeof viaAgent) => ({
      personToken: row.personToken,
      subject: row.subject,
      policy: row.policy,
      provenance: row.provenance,
    });
    expect(comparable(viaAgent)).toEqual({
      personToken: owner.subjectToken,
      subject: "identity",
      policy: "private",
      provenance: "provided",
    });
    expect(comparable(viaAgent)).toEqual(comparable(viaPage));
    // …and the two entrances leave the SAME folded state.
    expect(await getDisclosurePoliciesForPerson(t.db, owner.id)).toEqual(
      (await readPolicies()).policies,
    );
  });

  it("accepts the phone subject for a person with no contact-use number — the row's absence on the page is a display rule, not a refusal", async () => {
    expect((await readPolicies()).phoneContactUse).toBe(false);
    const result = await call(candidateContext(), "set_disclosure_policy", {
      personId: owner.id,
      subject: "phone",
      policy: "on_match",
    });
    expect(result.isError).not.toBe(true);
    const rows = await policyRows();
    expect(rows).toHaveLength(1);
    expect(rows[0]?.subject).toBe("phone");
    expect(rows[0]?.policy).toBe("on_match");
    expect((await readPolicies()).policies.phone).toBe("on_match");
  });

  it("a credential without disclosure:write is refused insufficient_scope with ZERO rows", async () => {
    const result = await call(scopedContext(["disclosure:read"]), "set_disclosure_policy", {
      personId: owner.id,
      subject: "identity",
      policy: "private",
    });
    expect(result.isError).toBe(true);
    expect(toolErrorEnvelopeOf(result)).toMatchObject({
      error: {
        code: "forbidden",
        reason: "insufficient_scope",
        details: { requiredScope: "disclosure:write" },
      },
    });
    expect(await t.db.select().from(disclosurePolicyRecords)).toHaveLength(0);
    // The read half of the same credential still answers.
    expect((await readPolicies(owner.id, scopedContext(["disclosure:read"]))).policies).toEqual({
      identity: "on_match",
      email: "on_scheduling",
      phone: "on_scheduling",
    });
  });

  it("is subject-bound: a bound credential cannot set ANOTHER person's stage — persona_mismatch, ZERO rows", async () => {
    const bystander = first(
      await t.db
        .insert(persons)
        .values({ name: "Third Party", resume: { ...resume, basics: { name: "Third Party" } } })
        .returning(),
    );
    const result = await call(candidateContext(), "set_disclosure_policy", {
      personId: bystander.id,
      subject: "identity",
      policy: "private",
    });
    expect(result.isError).toBe(true);
    expect(toolErrorEnvelopeOf(result)).toMatchObject({
      error: { code: "forbidden", reason: "persona_mismatch" },
    });
    expect(await t.db.select().from(disclosurePolicyRecords)).toHaveLength(0);
  });

  it("refuses person_not_found verbatim from the choke for an id that resolves to nobody — ZERO rows", async () => {
    const missingId = randomUUID();
    const result = await call(candidateContext(missingId), "set_disclosure_policy", {
      personId: missingId,
      subject: "identity",
      policy: "private",
    });
    expect(result.isError).toBe(true);
    expect(toolErrorEnvelopeOf(result)).toMatchObject({
      error: { code: "refused", reason: "person_not_found" },
    });
    expect(await t.db.select().from(disclosurePolicyRecords)).toHaveLength(0);
  });

  it("refuses a value outside the ladder at the input boundary with ZERO rows", async () => {
    const result = await call(candidateContext(), "set_disclosure_policy", {
      personId: owner.id,
      subject: "identity",
      policy: "always",
    });
    expect(result.isError).toBe(true);
    expect(await t.db.select().from(disclosurePolicyRecords)).toHaveLength(0);
  });
});

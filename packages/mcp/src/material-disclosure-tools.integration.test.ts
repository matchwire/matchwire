import { randomUUID } from "node:crypto";
import {
  disclosureEvents,
  getMaterialDisclosureOverviewForPerson,
  getMaterialPrivacySummaryForPerson,
  grantConsent,
  grantMaterialShare,
  materialConsentRecords,
  openThread,
  organizations,
  type Person,
  persons,
  profileImportSources,
  recordInterest,
  recordMaterialAccess,
  recordSharingEndMaterialClosures,
  setMaterialDisclosurePolicy,
  threads,
  withdrawMaterialShare,
} from "@matchwire/db";
import { createTestDb, first, seedJob, type TestDb, truncateAll } from "@matchwire/db/testing";
import {
  type CandidateProfile,
  type MaterialDisclosurePolicy,
  OPEN_THREAD_INPUT_VERSION,
  type ViewerContext,
  CANDIDATE_PROFILE_VERSION,
} from "@matchwire/schema";
import { eq } from "drizzle-orm";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import {
  grantMaterialShareTool,
  listMaterialDisclosureEventsTool,
  listMaterialDisclosuresTool,
  setMaterialDisclosurePolicyTool,
  withdrawMaterialShareTool,
} from "./material-disclosure-tools";
import { connectTools, type ToolCallResult } from "./testing/confidential-job-world";
import { expectInvalidCursorRefusal, expectPagedWalk } from "./testing/page-walk";
import type { ToolContext } from "./tool";
import { productTools } from "./tools";
import { toolErrorEnvelopeOf } from "./tool-error";

/**
 * With a real database, the disclosure-state read reproduces the person's own
 * /privacy summary exactly: the same seam, the same gate, one fold.
 *
 * The identity assertions are measured against NON-ZERO seeds. "The counts
 * come back right" passes on an empty shelf whether or not the read composes
 * the gate at all, so the shelf and the per-material consent stream are both
 * counted in the database inside the same test before the result is compared.
 */

const READ_TOOLS = [listMaterialDisclosuresTool, listMaterialDisclosureEventsTool];
const COMPANY_TOOLS = [grantMaterialShareTool, withdrawMaterialShareTool];
const DISCLOSURE_TOOLS = [...READ_TOOLS, setMaterialDisclosurePolicyTool, ...COMPANY_TOOLS];

const resume = {
  schemaVersion: CANDIDATE_PROFILE_VERSION,
  basics: { name: "Taro Disclosure" },
} as CandidateProfile;

let t: TestDb;
let viewer: ViewerContext;
let owner: Person;
/** Three grantee organizations, so a per-material count can differ per material. */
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
  owner = first(await t.db.insert(persons).values({ name: "Taro Disclosure", resume }).returning());
});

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

/** Whole-profile `full` — the gate's floor; without it every material reads closed. */
async function seedWholeProfileFull(granteeOrganizationId: string): Promise<void> {
  await grantConsent(t.db, {
    personId: owner.id,
    actorPersonId: owner.id,
    granteeOrganizationId,
    level: "full",
  });
}

/**
 * The three-material fixture AC1 compares against: one policy per material and
 * a different open-organization count per material, so a read that returned a
 * constant, or that dropped the per-material dimension, cannot pass.
 */
async function seedThreeMaterials(): Promise<{ first: string; second: string; third: string }> {
  const shelf = {
    first: await seedMaterial("Resume.pdf"),
    second: await seedMaterial("Portfolio.pdf"),
    third: await seedMaterial("Certificate.pdf"),
  };
  for (const organizationId of [orgA, orgB, orgC]) await seedWholeProfileFull(organizationId);
  // 1st: the private default plus two explicit grants → 2 open.
  for (const granteeOrganizationId of [orgA, orgB]) {
    await grantMaterialShare(t.db, {
      personId: owner.id,
      actorPersonId: owner.id,
      materialId: shelf.first,
      granteeOrganizationId,
    });
  }
  // 2nd: a milestone policy no pair has reached, plus one explicit grant → 1 open.
  await setMaterialDisclosurePolicy(t.db, {
    personId: owner.id,
    actorPersonId: owner.id,
    materialId: shelf.second,
    policy: "on_match",
  });
  await grantMaterialShare(t.db, {
    personId: owner.id,
    actorPersonId: owner.id,
    materialId: shelf.second,
    granteeOrganizationId: orgA,
  });
  // 3rd: the strictest milestone policy and no grant at all → 0 open.
  await setMaterialDisclosurePolicy(t.db, {
    personId: owner.id,
    actorPersonId: owner.id,
    materialId: shelf.third,
    policy: "on_interview_passed",
  });
  return shelf;
}

const ago = (minutes: number) => new Date(Date.now() - minutes * 60_000);

/** One consent act, stamped — the choke verbs stamp `now`, which cannot interleave. */
async function seedConsentRow(input: {
  materialId: string;
  kind: "policy_set" | "company_granted" | "company_withdrawn";
  policy?: MaterialDisclosurePolicy;
  granteeOrganizationId?: string;
  occurredAt: Date;
}): Promise<string> {
  return first(
    await t.db
      .insert(materialConsentRecords)
      .values({
        provenance: "provided",
        occurredAt: input.occurredAt,
        personToken: owner.subjectToken,
        materialId: input.materialId,
        kind: input.kind,
        policy: input.policy ?? null,
        granteeOrganizationId: input.granteeOrganizationId ?? null,
      })
      .returning(),
  ).id;
}

/** One recorded access, stamped. */
async function seedAccessRow(input: {
  materialId: string;
  action: "opened" | "viewed" | "downloaded";
  granteeOrganizationId: string;
  occurredAt: Date;
}): Promise<string> {
  return first(
    await t.db
      .insert(disclosureEvents)
      .values({
        provenance: "observed",
        occurredAt: input.occurredAt,
        personToken: owner.subjectToken,
        granteeOrganizationId: input.granteeOrganizationId,
        materialId: input.materialId,
        materialAction: input.action,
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

interface DisclosureRow {
  materialId: string;
  label: string;
  policy: string;
  openOrganizationCount: number;
  shares: { organizationId: string; organizationName: string; state: string }[];
}

async function listDisclosures(): Promise<DisclosureRow[]> {
  const result = await call(candidateContext(), "list_material_disclosures", {
    personId: owner.id,
    limit: 50,
  });
  expect(result.isError).not.toBe(true);
  return (result.structuredContent as { disclosures: DisclosureRow[] }).disclosures;
}

describe("registry", () => {
  it("the two company verbs are in the census on the same cut — candidate face, subject-bound", () => {
    for (const tool of COMPANY_TOOLS) {
      expect(productTools).toContain(tool);
      expect(tool.kind).toBe("write");
      expect(tool.scope).toBe("material");
      expect(tool.realm).toBe("candidate");
      expect(tool.subject.binding).toBe("required");
      if (tool.kind !== "write") throw new Error("must be a write");
      expect(tool.publishedJob).toBeUndefined();
    }
    // The grant is NOT idempotent (a repeat appends a second act and, under
    // full, a second receipt); the withdrawal is (a repeat moves nothing).
    expect(grantMaterialShareTool.annotations.idempotentHint).toBe(false);
    expect(withdrawMaterialShareTool.annotations.idempotentHint).toBe(true);
    // The grant takes NO organization id: the company is the conversation's.
    expect(Object.keys(grantMaterialShareTool.inputSchema).sort()).toEqual([
      "conversationId",
      "materialId",
      "personId",
    ]);
    expect(Object.keys(withdrawMaterialShareTool.inputSchema).sort()).toEqual([
      "materialId",
      "organizationId",
      "personId",
    ]);
  });
});

describe("list_material_disclosures", () => {
  it("distinguishes automatic and explicit permissions from readable materials and past access", async () => {
    const materialId = await seedMaterial("CV.pdf");
    const material = { personId: owner.id, actorPersonId: owner.id, materialId };
    await setMaterialDisclosurePolicy(t.db, { ...material, policy: "on_match" });

    // A reaches mutual interest with no request. B receives a grant while anonymous.
    const jobId = await seedJob(t.db, orgA, { publishedAt: ago(5) });
    const pair = { jobId, personToken: owner.subjectToken };
    await recordInterest(t.db, viewer, {
      ...pair,
      actorToken: owner.subjectToken,
      direction: "person_to_job",
      kind: "interested",
      occurredAt: ago(2),
    });
    await recordInterest(t.db, viewer, {
      ...pair,
      actorToken: (await seedBystander()).subjectToken,
      direction: "job_to_person",
      kind: "offered",
      occurredAt: ago(1),
    });
    await grantMaterialShare(t.db, { ...material, granteeOrganizationId: orgB });

    // C loses access by an explicit stop and D by the sharing-end clock.
    const orgD = first(
      await t.db.insert(organizations).values({ name: "Recipient D Ltd." }).returning(),
    ).id;
    for (const granteeOrganizationId of [orgC, orgD]) {
      await seedWholeProfileFull(granteeOrganizationId);
      await grantMaterialShare(t.db, { ...material, granteeOrganizationId });
    }
    await withdrawMaterialShare(t.db, { ...material, granteeOrganizationId: orgC });
    await t.db.transaction((tx) =>
      recordSharingEndMaterialClosures(tx, {
        personToken: owner.subjectToken,
        granteeOrganizationId: orgD,
        occurredAt: new Date(),
      }),
    );

    const row = first(await listDisclosures());
    expect(row.shares).toMatchObject([
      { organizationId: orgA, state: "granted" },
      { organizationId: orgB, state: "granted" },
      { organizationId: orgC, state: "withdrawn" },
      { organizationId: orgD, state: "withdrawn" },
    ]);
    expect(row.openOrganizationCount).toBe(1);
    expect(await getMaterialPrivacySummaryForPerson(t.db, owner.id)).toMatchObject([
      { materialId, openOrganizations: [{ organizationId: orgA }] },
    ]);
    const events = await listEvents();
    for (const share of row.shares) {
      const history = events.filter((event) => event.organizationName === share.organizationName);
      const kinds = history.map((event) => event.kind ?? event.action).sort();
      const expected = ["company_granted"];
      if (share.organizationId !== orgB) expected.push("opened");
      if (share.state === "withdrawn") expected.push("company_withdrawn");
      expect(kinds).toEqual(expected.sort());
    }

    const result = await call(candidateContext(), "withdraw_material_share", {
      personId: owner.id,
      materialId: row.materialId,
      organizationId: first(row.shares).organizationId,
    });
    expect(result.isError).not.toBe(true);
    const after = first(await listDisclosures());
    expect(after.openOrganizationCount).toBe(0);
    expect(after.shares.slice(0, 2)).toMatchObject([
      { organizationId: orgA, state: "withdrawn" },
      { organizationId: orgB, state: "granted" },
    ]);
  });

  it("returns each material's policy and current open count, in shelf order", async () => {
    const shelf = await seedThreeMaterials();
    // The seeds are counted in the database first: an identity comparison
    // against a fixture that silently failed to insert is a vacuous green.
    // The whole-profile consent arm is deliberately NOT counted here, because
    // the identity assertion below is what binds it. Measured: dropping that
    // arm alone leaves both counts green and turns the comparison red —
    // openOrganizationCount 2→0 and 1→0, with the policies unchanged.
    const materialRows = await t.db
      .select()
      .from(profileImportSources)
      .where(eq(profileImportSources.personId, owner.id));
    const consentRows = await t.db
      .select()
      .from(materialConsentRecords)
      .where(eq(materialConsentRecords.personToken, owner.subjectToken));
    expect(materialRows).toHaveLength(3);
    expect(consentRows.length).toBeGreaterThanOrEqual(5);

    const shareA = { organizationId: orgA, organizationName: "Recipient A Ltd.", state: "granted" };
    const shareB = { organizationId: orgB, organizationName: "Recipient B Ltd.", state: "granted" };
    expect(await listDisclosures()).toEqual([
      {
        materialId: shelf.first,
        label: "Resume.pdf",
        policy: "private",
        openOrganizationCount: 2,
        shares: [shareA, shareB],
      },
      {
        materialId: shelf.second,
        label: "Portfolio.pdf",
        policy: "on_match",
        openOrganizationCount: 1,
        shares: [shareA],
      },
      {
        materialId: shelf.third,
        label: "Certificate.pdf",
        policy: "on_interview_passed",
        openOrganizationCount: 0,
        shares: [],
      },
    ]);
  });

  it("names an organization only where the person's own consent record already names it — the shelf's standings, never a roster of who can reach", async () => {
    // Three organizations hold whole-profile full toward the owner; the
    // person's own material record names two of them (explicit grants on the
    // first two materials) and never the third. The read names exactly those
    // two, in `shares`, and the third — reachable by policy, named by nobody
    // — appears nowhere on the wire, the receipt stream's own footing.
    await seedThreeMaterials();
    const names = (await t.db.select().from(organizations)).map((row) => row.name);
    expect(names).toHaveLength(3);
    const wire = JSON.stringify(await listDisclosures());
    for (const named of ["Recipient A Ltd.", "Recipient B Ltd.", orgA, orgB]) {
      expect(wire).toContain(named);
    }
    for (const unnamed of ["Recipient C Ltd.", orgC]) expect(wire).not.toContain(unnamed);
  });

  it("walks pages by cursor and refuses a bad cursor", async () => {
    await seedThreeMaterials();
    const callList = (args: { limit?: number; cursor?: string }) =>
      call(candidateContext(), "list_material_disclosures", { personId: owner.id, ...args });
    await expectPagedWalk({
      call: callList,
      itemsField: "disclosures",
      keyOf: (row) => (row as DisclosureRow).materialId,
      expectTotal: 3,
    });
    await expectInvalidCursorRefusal(callList, "list_material_disclosures");
  });

  it("answers an unknown person with an empty list rather than an existence oracle", async () => {
    await seedThreeMaterials();
    const missingId = randomUUID();
    const result = await call(candidateContext(missingId), "list_material_disclosures", {
      personId: missingId,
    });
    expect(result.isError).not.toBe(true);
    expect(result.structuredContent).toMatchObject({ disclosures: [] });
  });

  it("refuses a malformed id at the input boundary — never a not_found about a person", async () => {
    const result = await call(candidateContext(), "list_material_disclosures", {
      personId: "not-a-uuid",
    });
    expect(result.isError).toBe(true);
    // The refusal belongs to the input contract, not to an answer about
    // whether such a person exists: `not_found` never rides this call.
    expect(JSON.stringify(result)).not.toContain("not_found");
  });
});

interface EventRow {
  source: "consent" | "access";
  id: string;
  kind?: string;
  action?: string;
  policy?: string | null;
  organizationName: string | null;
  materialLabel: string | null;
  occurredAt: string;
}

async function listEvents(): Promise<EventRow[]> {
  const result = await call(candidateContext(), "list_material_disclosure_events", {
    personId: owner.id,
    limit: 50,
  });
  expect(result.isError).not.toBe(true);
  return (result.structuredContent as { events: EventRow[] }).events;
}

/**
 * Five rows on five distinct instants, deliberately ALTERNATING between the
 * two tables: the choke verbs stamp `now`, so a fixture built through them
 * could never prove the merge orders across streams rather than concatenating
 * them.
 */
async function seedAlternatingStream(materialId: string): Promise<string[]> {
  const consentA = await seedConsentRow({
    materialId,
    kind: "policy_set",
    policy: "on_match",
    occurredAt: ago(50),
  });
  const accessA = await seedAccessRow({
    materialId,
    action: "opened",
    granteeOrganizationId: orgA,
    occurredAt: ago(40),
  });
  const consentB = await seedConsentRow({
    materialId,
    kind: "company_granted",
    granteeOrganizationId: orgB,
    occurredAt: ago(30),
  });
  const accessB = await seedAccessRow({
    materialId,
    action: "downloaded",
    granteeOrganizationId: orgB,
    occurredAt: ago(20),
  });
  const consentC = await seedConsentRow({
    materialId,
    kind: "company_withdrawn",
    granteeOrganizationId: orgB,
    occurredAt: ago(10),
  });
  return [consentC, accessB, consentB, accessA, consentA];
}

function expectSourceAxes(events: EventRow[]) {
  expect(events[4]).toMatchObject({ source: "consent", policy: "on_match" });
  expect(events[4]?.organizationName).toBeNull();
  expect(events[0]).toMatchObject({ source: "consent", organizationName: "Recipient B Ltd." });
  expect(events[1]).toMatchObject({ source: "access", organizationName: "Recipient B Ltd." });
}

describe("list_material_disclosure_events", () => {
  it("folds the person's acts and the recorded accesses into one newest-first stream", async () => {
    const materialId = await seedMaterial("Resume.pdf");
    const expectedIds = await seedAlternatingStream(materialId);
    // Both arms are counted in the database before the fold is judged: a
    // merge assertion over one empty table would still look ordered.
    const actRows = await t.db
      .select()
      .from(materialConsentRecords)
      .where(eq(materialConsentRecords.personToken, owner.subjectToken));
    const accessRows = await t.db
      .select()
      .from(disclosureEvents)
      .where(eq(disclosureEvents.personToken, owner.subjectToken));
    expect(actRows).toHaveLength(3);
    expect(accessRows).toHaveLength(2);

    const events = await listEvents();
    expect(events.map((event) => event.id)).toEqual(expectedIds);
    // The sources really alternate, so the order is the MERGE's and not one
    // stream's concatenated after the other. Measured: dropping the tool's
    // cross-stream sort leaves the ids in concat order and fails the line
    // above — the two access ids move to the end.
    expect(events.map((event) => event.source)).toEqual([
      "consent",
      "access",
      "consent",
      "access",
      "consent",
    ]);
    expect(events.map((event) => event.kind ?? event.action)).toEqual([
      "company_withdrawn",
      "downloaded",
      "company_granted",
      "opened",
      "policy_set",
    ]);
    // Each source carries its own axis and only its own: `policy` rides the
    // act that set one, and the two company verbs name the organization.
    expectSourceAxes(events);
    for (const event of events) expect(event.materialLabel).toBe("Resume.pdf");
    // Newest first, strictly, across the whole stream.
    const stamps = events.map((event) => event.occurredAt);
    expect([...stamps].sort().reverse()).toEqual(stamps);
  });

  it("keys the cursor on `<source>:<id>`, which is unique across both tables", async () => {
    const materialId = await seedMaterial("Resume.pdf");
    await seedAlternatingStream(materialId);
    const events = await listEvents();
    // The resume anchor is matched by EQUALITY, so a duplicate key would
    // silently restart a page at the wrong row. An id alone is unique only
    // within its own table — the composite is what the tool actually pages on.
    const keys = events.map((event) => `${event.source}:${event.id}`);
    expect(keys).toHaveLength(5);
    expect(new Set(keys).size).toBe(keys.length);
  });

  it("walks without loss when the two tables issue the SAME id", async () => {
    // The prefix is only load-bearing when the ids actually collide, and two
    // random uuids never will — so the collision is forced. Nothing
    // constrains the two tables' primary keys to differ: neither references
    // the other. The duplicate is placed at positions 0 and 2 of a four-row
    // stream deliberately: `pageFromArray` resumes with `findIndex`, which
    // returns the FIRST match, so a bare-`id` key only misbehaves once the
    // anchor is the SECOND occurrence and rows remain after it. Measured:
    // with the tool's key narrowed to `event.id`, the walk resumes at the
    // wrong anchor and never reaches its final page — the fourth `limit: 1`
    // read still hands back a nextCursor.
    const materialId = await seedMaterial("Resume.pdf");
    const shared = randomUUID();
    await t.db.insert(disclosureEvents).values({
      id: shared,
      provenance: "observed",
      occurredAt: ago(10),
      personToken: owner.subjectToken,
      granteeOrganizationId: orgA,
      materialId,
      materialAction: "opened",
    });
    await seedConsentRow({
      materialId,
      kind: "company_granted",
      granteeOrganizationId: orgA,
      occurredAt: ago(20),
    });
    await t.db.insert(materialConsentRecords).values({
      id: shared,
      provenance: "provided",
      occurredAt: ago(30),
      personToken: owner.subjectToken,
      materialId,
      kind: "company_withdrawn",
      granteeOrganizationId: orgA,
    });
    await seedAccessRow({
      materialId,
      action: "downloaded",
      granteeOrganizationId: orgA,
      occurredAt: ago(40),
    });

    const events = await listEvents();
    expect(events.filter((event) => event.id === shared)).toHaveLength(2);
    await expectPagedWalk({
      call: (args) =>
        call(candidateContext(), "list_material_disclosure_events", {
          personId: owner.id,
          ...args,
        }),
      itemsField: "events",
      keyOf: (row) => `${(row as EventRow).source}:${(row as EventRow).id}`,
      expectTotal: 4,
    });
  });

  it("walks pages by cursor and refuses a bad cursor", async () => {
    const materialId = await seedMaterial("Resume.pdf");
    await seedAlternatingStream(materialId);
    const callList = (args: { limit?: number; cursor?: string }) =>
      call(candidateContext(), "list_material_disclosure_events", { personId: owner.id, ...args });
    await expectPagedWalk({
      call: callList,
      itemsField: "events",
      keyOf: (row) => `${(row as EventRow).source}:${(row as EventRow).id}`,
      expectTotal: 5,
    });
    await expectInvalidCursorRefusal(callList, "list_material_disclosure_events");
  });

  it("keeps the receipts after the material is deleted, with a null label", async () => {
    const materialId = await seedMaterial("Resume.pdf");
    await seedAlternatingStream(materialId);
    expect((await listEvents()).every((event) => event.materialLabel === "Resume.pdf")).toBe(true);
    await t.db.delete(profileImportSources).where(eq(profileImportSources.id, materialId));
    const events = await listEvents();
    // The events outlive the material (ADR-0159): every row survives, and the
    // label is null rather than the row vanishing.
    expect(events).toHaveLength(5);
    for (const event of events) expect(event.materialLabel).toBeNull();
  });

  it("names the organization that reached the material, never the individual who did", async () => {
    const shelf = await seedThreeMaterials();
    const staff = first(
      await t.db.insert(persons).values({ name: "Viewing Employee", resume }).returning(),
    );
    // The PRODUCTION recorder writes the row, so the columns read below are the ones it leaves.
    const recorded = await recordMaterialAccess(
      t.db,
      { organizationId: orgA },
      {
        personId: owner.id,
        materialId: shelf.first,
        level: "full",
        action: "viewed",
      },
    );
    expect(recorded).toBe(true);
    const stored = await t.db
      .select()
      .from(disclosureEvents)
      .where(eq(disclosureEvents.materialAction, "viewed"));
    expect(stored).toHaveLength(1);
    // The row names the grantee organization only — no accessor column exists.
    expect(Object.keys(stored[0] ?? {})).not.toContain("accessorToken");

    const events = await listEvents();
    const viewed = events.filter((event) => event.action === "viewed");
    expect(viewed).toHaveLength(1);
    expect(viewed[0]?.organizationName).toBe("Recipient A Ltd.");
    // Nothing identifying the staff member reaches the wire — not the token,
    // not the person id, not the name (the row never stored any of them).
    const wire = JSON.stringify(events);
    for (const identity of [staff.subjectToken, staff.id, "Viewing Employee"]) {
      expect(wire).not.toContain(identity);
    }
    // Value assertions alone would miss a NEW accessor field carrying a value
    // this fixture never produced, so the receipt's field set is pinned by
    // identity as well.
    expect(Object.keys(viewed[0] ?? {}).sort()).toEqual([
      "action",
      "id",
      "materialLabel",
      "occurredAt",
      "organizationName",
      "source",
    ]);
  });

  it("answers an unknown person with an empty list rather than an existence oracle", async () => {
    const materialId = await seedMaterial("Resume.pdf");
    await seedAlternatingStream(materialId);
    const missingId = randomUUID();
    const result = await call(candidateContext(missingId), "list_material_disclosure_events", {
      personId: missingId,
    });
    expect(result.isError).not.toBe(true);
    expect(result.structuredContent).toMatchObject({ events: [] });
  });

  it("refuses a malformed id at the input boundary — never a not_found about a person", async () => {
    const result = await call(candidateContext(), "list_material_disclosure_events", {
      personId: "not-a-uuid",
    });
    expect(result.isError).toBe(true);
    expect(JSON.stringify(result)).not.toContain("not_found");
  });
});

/** The person's own `material_consent_records` rows, oldest first. */
async function consentRows() {
  return (
    await t.db
      .select()
      .from(materialConsentRecords)
      .where(eq(materialConsentRecords.personToken, owner.subjectToken))
  ).sort((a, b) => a.occurredAt.getTime() - b.occurredAt.getTime());
}

/** A credential that carries exactly the scopes named — the OAuth consent's own shape. */
function scopedContext(scopes: string[], personId: string | null = owner.id): ToolContext {
  return { db: t.db, viewer, credential: { scopes, personId, realm: "candidate" } };
}

describe("set_material_disclosure_policy", () => {
  it("writes exactly ONE policy_set row through the choke, identical to the row the privacy page's entrance writes for the same input, and the state read shows it", async () => {
    const materialId = await seedMaterial("Resume.pdf");
    expect(await consentRows()).toHaveLength(0);
    expect((await listDisclosures())[0]?.policy).toBe("private");

    const result = await call(scopedContext(["material:write"]), "set_material_disclosure_policy", {
      personId: owner.id,
      materialId,
      policy: "on_match",
    });
    expect(result.isError).not.toBe(true);
    const wire = result.structuredContent as { materialId: string; policy: string; setAt: string };
    expect(wire.materialId).toBe(materialId);
    expect(wire.policy).toBe("on_match");
    const [viaAgent, ...rest] = await consentRows();
    expect(rest).toHaveLength(0);
    if (viaAgent === undefined) throw new Error("the tool wrote no row");
    expect(viaAgent.occurredAt.toISOString()).toBe(wire.setAt);

    // The page's entrance (`changeMaterialDisclosure({ kind: "policy" })` in
    // apps/web) is the choke called with the session's person as BOTH
    // personId and actorPersonId — the identical argument shape the tool
    // passes. Written here with that shape, the second row must match the
    // first on every stored column that is not the row's own identity or
    // instant.
    await setMaterialDisclosurePolicy(t.db, {
      personId: owner.id,
      actorPersonId: owner.id,
      materialId,
      policy: "on_match",
    });
    const rows = await consentRows();
    expect(rows).toHaveLength(2);
    const viaPage = rows[1];
    if (viaPage === undefined) throw new Error("two rows expected");
    const comparable = (consentRow: typeof viaAgent) => ({
      personToken: consentRow.personToken,
      materialId: consentRow.materialId,
      kind: consentRow.kind,
      policy: consentRow.policy,
      granteeOrganizationId: consentRow.granteeOrganizationId,
      provenance: consentRow.provenance,
    });
    expect(comparable(viaAgent)).toEqual({
      personToken: owner.subjectToken,
      materialId,
      kind: "policy_set",
      policy: "on_match",
      granteeOrganizationId: null,
      provenance: "provided",
    });
    expect(comparable(viaAgent)).toEqual(comparable(viaPage));
    // …and the state read — the /privacy summary's own seam — shows the fold.
    const [row] = await listDisclosures();
    expect(row).toMatchObject({ materialId, policy: "on_match", openOrganizationCount: 0 });
  });

  it("refuses ANOTHER person's material with the choke's material_not_found and ZERO rows", async () => {
    const bystander = first(
      await t.db
        .insert(persons)
        .values({ name: "Third Party", resume: { ...resume, basics: { name: "Third Party" } } })
        .returning(),
    );
    const foreign = first(
      await t.db
        .insert(profileImportSources)
        .values({
          personId: bystander.id,
          kind: "file_document",
          ref: "imports/test/foreign.pdf",
          label: "foreign.pdf",
          status: "drafted",
        })
        .returning(),
    ).id;
    const result = await call(candidateContext(), "set_material_disclosure_policy", {
      personId: owner.id,
      materialId: foreign,
      policy: "on_match",
    });
    expect(result.isError).toBe(true);
    expect(toolErrorEnvelopeOf(result)).toMatchObject({
      error: { code: "refused", reason: "material_not_found" },
    });
    expect(await t.db.select().from(materialConsentRecords)).toHaveLength(0);
  });
});

/** Somebody who is not the owner — the persona-mismatch and foreign-row fixtures. */
async function seedBystander(): Promise<Person> {
  return first(
    await t.db
      .insert(persons)
      .values({ name: "Third Party", resume: { ...resume, basics: { name: "Third Party" } } })
      .returning(),
  );
}

/** A gate-eligible material that belongs to somebody else. */
async function seedForeignMaterial(): Promise<string> {
  const bystander = await seedBystander();
  return first(
    await t.db
      .insert(profileImportSources)
      .values({
        personId: bystander.id,
        kind: "file_document",
        ref: "imports/test/foreign.pdf",
        label: "foreign.pdf",
        status: "drafted",
      })
      .returning(),
  ).id;
}

/**
 * One conversation between the owner and `organizationId` — the room whose
 * "share now" the grant tool mirrors. A free-standing thread (no job subject)
 * is enough: the grant reads the thread's own employer, never its topic.
 */
async function seedConversation(
  organizationId: string,
  options: { closed?: boolean } = {},
): Promise<string> {
  const employer = first(
    await t.db
      .insert(persons)
      .values({ name: "Hiring Staff", resume: { ...resume, basics: { name: "Hiring Staff" } } })
      .returning(),
  );
  const thread = await openThread(t.db, {
    schemaVersion: OPEN_THREAD_INPUT_VERSION,
    organizationId,
    participants: [
      { personId: owner.id, role: "candidate" },
      { personId: employer.id, role: "employer" },
    ],
  });
  if (options.closed === true) {
    await t.db.update(threads).set({ closedAt: new Date() }).where(eq(threads.id, thread.id));
  }
  return thread.id;
}

/** The columns two consent rows must agree on when they are the same act by two entrances. */
function comparableConsentRow(row: typeof materialConsentRecords.$inferSelect) {
  return {
    personToken: row.personToken,
    materialId: row.materialId,
    kind: row.kind,
    policy: row.policy,
    granteeOrganizationId: row.granteeOrganizationId,
    grantTrigger: row.grantTrigger,
    provenance: row.provenance,
  };
}

describe("grant_material_share", () => {
  it("writes exactly ONE company_granted row toward the conversation's company, identical to the row the room's entrance writes, and the shares list shows it", async () => {
    const materialId = await seedMaterial("Resume.pdf");
    const conversationId = await seedConversation(orgB);
    expect(await consentRows()).toHaveLength(0);
    expect((await listDisclosures())[0]?.shares).toEqual([]);

    const result = await call(scopedContext(["material:write"]), "grant_material_share", {
      personId: owner.id,
      materialId,
      conversationId,
    });
    expect(result.isError).not.toBe(true);
    const wire = result.structuredContent as {
      materialId: string;
      organizationId: string;
      organizationName: string;
      state: string;
      recordedAt: string;
    };
    // The company is the CONVERSATION's — no organization id was passed.
    expect(wire).toMatchObject({
      materialId,
      organizationId: orgB,
      organizationName: "Recipient B Ltd.",
      state: "granted",
    });
    const [viaAgent, ...rest] = await consentRows();
    expect(rest).toHaveLength(0);
    if (viaAgent === undefined) throw new Error("the tool wrote no row");
    expect(viaAgent.occurredAt.toISOString()).toBe(wire.recordedAt);
    // Below whole-profile full, the act stands and no receipt is written.
    expect(await t.db.select().from(disclosureEvents)).toHaveLength(0);

    // The room's entrance (`changeMaterialDisclosure({ kind: "grant" })` in
    // apps/web) is the choke called with the session's person as BOTH
    // personId and actorPersonId and the room's company as the grantee — the
    // identical argument shape the tool passes.
    await grantMaterialShare(t.db, {
      personId: owner.id,
      actorPersonId: owner.id,
      materialId,
      granteeOrganizationId: orgB,
    });
    const rows = await consentRows();
    expect(rows).toHaveLength(2);
    const viaPage = rows[1];
    if (viaPage === undefined) throw new Error("two rows expected");
    expect(comparableConsentRow(viaAgent)).toEqual({
      personToken: owner.subjectToken,
      materialId,
      kind: "company_granted",
      policy: null,
      granteeOrganizationId: orgB,
      grantTrigger: null,
      provenance: "provided",
    });
    expect(comparableConsentRow(viaAgent)).toEqual(comparableConsentRow(viaPage));
    // …and the state read — the shelf's own seam — shows the standing.
    const [row] = await listDisclosures();
    expect(row?.shares).toEqual([
      { organizationId: orgB, organizationName: "Recipient B Ltd.", state: "granted" },
    ]);
  });

  it("refuses a conversation that is not the person's own, and an unknown id, with not_found and ZERO rows", async () => {
    const materialId = await seedMaterial("Resume.pdf");
    // Another person's room with orgA — the owner is not a participant.
    const bystander = await seedBystander();
    const employer = first(
      await t.db
        .insert(persons)
        .values({ name: "Hiring Staff", resume: { ...resume, basics: { name: "Hiring Staff" } } })
        .returning(),
    );
    const foreign = await openThread(t.db, {
      schemaVersion: OPEN_THREAD_INPUT_VERSION,
      organizationId: orgA,
      participants: [
        { personId: bystander.id, role: "candidate" },
        { personId: employer.id, role: "employer" },
      ],
    });
    for (const conversationId of [foreign.id, randomUUID()]) {
      const result = await call(candidateContext(), "grant_material_share", {
        personId: owner.id,
        materialId,
        conversationId,
      });
      expect(result.isError).toBe(true);
      expect(toolErrorEnvelopeOf(result)).toMatchObject({ error: { code: "not_found" } });
    }
    expect(await t.db.select().from(materialConsentRecords)).toHaveLength(0);
    expect(await t.db.select().from(disclosureEvents)).toHaveLength(0);
  });

  it("refuses a CLOSED conversation with conversation_closed and ZERO rows — the room shows no share button once the clock closed it", async () => {
    const materialId = await seedMaterial("Resume.pdf");
    await seedWholeProfileFull(orgA);
    const conversationId = await seedConversation(orgA, { closed: true });
    const result = await call(candidateContext(), "grant_material_share", {
      personId: owner.id,
      materialId,
      conversationId,
    });
    expect(result.isError).toBe(true);
    expect(toolErrorEnvelopeOf(result)).toMatchObject({
      error: { code: "refused", reason: "conversation_closed" },
    });
    expect(await t.db.select().from(materialConsentRecords)).toHaveLength(0);
    expect(await t.db.select().from(disclosureEvents)).toHaveLength(0);
  });

  it("refuses ANOTHER person's material with the choke's material_not_found and ZERO rows", async () => {
    const conversationId = await seedConversation(orgA);
    const foreign = await seedForeignMaterial();
    const result = await call(candidateContext(), "grant_material_share", {
      personId: owner.id,
      materialId: foreign,
      conversationId,
    });
    expect(result.isError).toBe(true);
    expect(toolErrorEnvelopeOf(result)).toMatchObject({
      error: { code: "refused", reason: "material_not_found" },
    });
    expect(await t.db.select().from(materialConsentRecords)).toHaveLength(0);
  });
});

describe("withdraw_material_share", () => {
  it("writes exactly ONE company_withdrawn row, identical to the row the shelf's entrance writes, adds no receipt, and the standing and the count move", async () => {
    const materialId = await seedMaterial("Resume.pdf");
    await seedWholeProfileFull(orgA);
    await grantMaterialShare(t.db, {
      personId: owner.id,
      actorPersonId: owner.id,
      materialId,
      granteeOrganizationId: orgA,
    });
    expect((await listDisclosures())[0]).toMatchObject({
      openOrganizationCount: 1,
      shares: [{ organizationId: orgA, state: "granted" }],
    });
    const receiptsBefore = await t.db.select().from(disclosureEvents);
    expect(receiptsBefore).toHaveLength(1);

    const result = await call(scopedContext(["material:write"]), "withdraw_material_share", {
      personId: owner.id,
      materialId,
      organizationId: orgA,
    });
    expect(result.isError).not.toBe(true);
    const wire = result.structuredContent as {
      materialId: string;
      organizationId: string;
      state: string;
      recordedAt: string;
    };
    expect(wire).toMatchObject({ materialId, organizationId: orgA, state: "withdrawn" });
    const rows = await consentRows();
    expect(rows.map((row) => row.kind)).toEqual(["company_granted", "company_withdrawn"]);
    const viaAgent = rows[1];
    if (viaAgent === undefined) throw new Error("the tool wrote no row");
    expect(viaAgent.occurredAt.toISOString()).toBe(wire.recordedAt);
    // No receipt rides along with a withdrawal.
    expect(await t.db.select().from(disclosureEvents)).toEqual(receiptsBefore);

    // The shelf's entrance (`changeMaterialDisclosure({ kind: "withdraw" })`)
    // is the choke with the identical argument shape.
    await withdrawMaterialShare(t.db, {
      personId: owner.id,
      actorPersonId: owner.id,
      materialId,
      granteeOrganizationId: orgA,
    });
    const viaPage = (await consentRows())[2];
    if (viaPage === undefined) throw new Error("three rows expected");
    expect(comparableConsentRow(viaAgent)).toEqual({
      personToken: owner.subjectToken,
      materialId,
      kind: "company_withdrawn",
      policy: null,
      granteeOrganizationId: orgA,
      grantTrigger: null,
      provenance: "provided",
    });
    expect(comparableConsentRow(viaAgent)).toEqual(comparableConsentRow(viaPage));
    expect((await listDisclosures())[0]).toMatchObject({
      openOrganizationCount: 0,
      shares: [{ organizationId: orgA, organizationName: "Recipient A Ltd.", state: "withdrawn" }],
    });
  });

  it("refuses ANOTHER person's material with the choke's own reason (material_not_found) and ZERO rows", async () => {
    const foreign = await seedForeignMaterial();
    const result = await call(candidateContext(), "withdraw_material_share", {
      personId: owner.id,
      materialId: foreign,
      organizationId: orgA,
    });
    expect(result.isError).toBe(true);
    expect(toolErrorEnvelopeOf(result)).toMatchObject({
      error: { code: "refused", reason: "material_not_found" },
    });
    expect(await t.db.select().from(materialConsentRecords)).toHaveLength(0);
  });
});

function expectNonVacuousShares(rows: DisclosureRow[]) {
  expect(rows[0]?.shares).toEqual([
    { organizationId: orgA, organizationName: "Recipient A Ltd.", state: "granted" },
    { organizationId: orgB, organizationName: "Recipient B Ltd.", state: "withdrawn" },
  ]);
  expect(rows[1]?.shares).toEqual([
    { organizationId: orgA, organizationName: "Recipient A Ltd.", state: "granted" },
  ]);
  expect(rows[2]?.shares).toEqual([]);
}

describe("list_material_disclosures.shares", () => {
  it("carries the shelf's own standings list per material — element and order identical to the overview seam, [] where the person never acted", async () => {
    const shelf = await seedThreeMaterials();
    // A withdrawal on the first material's second grantee, so both standings
    // appear, name-ordered, with different states.
    await withdrawMaterialShare(t.db, {
      personId: owner.id,
      actorPersonId: owner.id,
      materialId: shelf.first,
      granteeOrganizationId: orgB,
    });
    const overview = await getMaterialDisclosureOverviewForPerson(t.db, owner.id);
    if (overview === null) throw new Error("the owner must resolve");
    const rows = await listDisclosures();
    expect(rows.map((row) => row.materialId)).toEqual([shelf.first, shelf.second, shelf.third]);
    for (const row of rows) {
      expect(row.shares).toEqual(overview.get(row.materialId)?.shares ?? []);
    }
    // Non-vacuous: the fixture really produces a two-entry list with both
    // states, a one-entry list, and an empty one.
    expectNonVacuousShares(rows);
    // …and the withdrawn standing left the count (grants and reach are
    // folded there; the standings list is the person's own record).
    expect(rows[0]?.openOrganizationCount).toBe(1);
  });
});

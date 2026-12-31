import {
  consentRecords,
  contactShareRecords,
  disclosureEvents,
  fileMaterialRequest,
  fulfillMaterialRequestByGrant,
  grantConsent,
  grantMaterialShare,
  jobs,
  listMaterialShareStatesForPair,
  MATERIAL_REQUEST_REFUSAL_MESSAGES,
  materialConsentRecords,
  MaterialRequestRefusedError,
  materialRequests,
  notificationDeliveries,
  openThread,
  organizations,
  orgMemberships,
  persons,
  postMessage,
  profileImportSources,
  setDisclosurePolicy,
  setMaterialDisclosurePolicy,
  withdrawConsent,
  withdrawMaterialShare,
} from "@matchwire/db";
import {
  createTestDb,
  first,
  type TestDb,
  truncateAll,
  openCandidacyForTest,
} from "@matchwire/db/testing";
import {
  OPEN_THREAD_INPUT_VERSION,
  POST_MESSAGE_INPUT_VERSION,
  type ViewerContext,
  CANDIDATE_PROFILE_VERSION,
  JOB_POSTING_VERSION,
} from "@matchwire/schema";
import type { Client } from "@modelcontextprotocol/client";
import { eq } from "drizzle-orm";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { getEmployerThreadTool } from "./employer-thread-tools";
import {
  declineMaterialRequestTool,
  listMaterialRequestsTool,
  requestMaterialTool,
  shareMaterialTool,
} from "./material-request-tools";
import { getPipelineCandidacyTool } from "./pipeline-tools";
import { connectTools, type ToolCallResult } from "./testing/confidential-job-world";
import type { ToolContext } from "./tool";
import { toolErrorPayloadFromDbError, toolErrorEnvelopeOf } from "./tool-error";
import { renderToolError } from "./tool-text";

const ALL_TOOLS = [
  requestMaterialTool,
  listMaterialRequestsTool,
  shareMaterialTool,
  declineMaterialRequestTool,
  getPipelineCandidacyTool,
  getEmployerThreadTool,
];

const resume = { schemaVersion: CANDIDATE_PROFILE_VERSION, basics: { name: "Candidate" } };

let t: TestDb;
let viewer: ViewerContext;
let organizationId: string;
let otherOrganizationId: string;

beforeAll(async () => {
  t = await createTestDb();
});

afterAll(async () => {
  await t.drop();
});

beforeEach(async () => {
  await truncateAll(t.db);
  organizationId = first(
    await t.db.insert(organizations).values({ name: "material organization" }).returning(),
  ).id;
  otherOrganizationId = first(
    await t.db.insert(organizations).values({ name: "other organization" }).returning(),
  ).id;
  viewer = { organizationId, viewerToken: crypto.randomUUID() };
});

async function seedPerson(name = "Candidate") {
  return first(await t.db.insert(persons).values({ name, resume }).returning());
}

/**
 * An employer-side person WITH the organization membership that makes them
 * staff. Every `requesterPersonId` below is one: the roster fence
 * asks, so the fixture says it rather than leaving it to be inferred from a
 * name.
 */
async function seedStaff(
  name = "Hiring Staff",
  organization: string = organizationId,
  role: "member" | "admin" = "member",
) {
  const person = await seedPerson(name);
  await t.db
    .insert(orgMemberships)
    .values({ organizationId: organization, personId: person.id, role });
  return person;
}

async function seedJob(owner: string = organizationId, title = "Founding Engineer") {
  return first(
    await t.db
      .insert(jobs)
      .values({
        organizationId: owner,
        title,
        posting: {
          schemaVersion: JOB_POSTING_VERSION,
          title,
          description: "Build the marketplace.",
          hiringOrganization: { name: "matchwire" },
        },
        publishedAt: new Date(),
      })
      .returning(),
  );
}

async function seedMaterial(personId: string, label = "resume.pdf") {
  return first(
    await t.db
      .insert(profileImportSources)
      .values({
        personId,
        kind: "file_document",
        ref: "imports/test/resume.pdf",
        label,
        status: "drafted",
      })
      .returning(),
  );
}

/** An applied pair: the simplest relationship container, plus the candidacy id for the detail read. */
async function seedCandidacyPair() {
  const candidate = await seedPerson();
  const staff = await seedStaff();
  const job = await seedJob();
  const { candidacy } = await openCandidacyForTest(t.db, {
    personId: candidate.id,
    jobId: job.id,
  });
  return { candidate, staff, job, candidacy };
}

/**
 * A scout-lineage conversation with NO selection record: an employer↔candidate
 * thread with a job subject and nothing else — no candidacy, no nomination.
 * This is the shape a pair has before the room's first slot proposal.
 */
async function seedBareConversationPair(organization: string = organizationId) {
  const candidate = await seedPerson("Target Candidate");
  // The seated staff member holds the company's voice as an admin.
  const employer = await seedStaff("Hiring Staff", organization, "admin");
  const job = await seedJob(organization);
  const thread = await openThread(t.db, {
    schemaVersion: OPEN_THREAD_INPUT_VERSION,
    organizationId: organization,
    subject: { kind: "job", ref: job.id },
    participants: [
      { personId: candidate.id, role: "candidate" },
      { personId: employer.id, role: "employer" },
    ],
  });
  await postMessage(
    t.db,
    {
      schemaVersion: POST_MESSAGE_INPUT_VERSION,
      threadId: thread.id,
      senderPersonId: employer.id,
      body: "I saw your profile and wanted to get in touch.",
    },
    "employer",
  );
  return { candidate, employer, job, thread };
}

/**
 * A scout-lineage pair WITH its relationship: the bare conversation plus the
 * pair's candidacy — the selection record the room's first slot proposal
 * opens in production; here the test opens it directly with the testing
 * seed. Still NO nomination (R10: nomination presence is irrelevant to
 * material verbs).
 */
async function seedConversationPair(organization: string = organizationId) {
  const pair = await seedBareConversationPair(organization);
  const { candidacy } = await openCandidacyForTest(t.db, {
    personId: pair.candidate.id,
    jobId: pair.job.id,
  });
  return { ...pair, candidacy };
}

function gateContext(): ToolContext {
  return {
    db: t.db,
    viewer,
    credential: { scopes: ["*"], personId: null, realm: "employer" },
  };
}

async function connectedClient(ctx: ToolContext = gateContext()) {
  return await connectTools(ALL_TOOLS, ctx);
}

async function call(
  client: Client,
  name: string,
  args: Record<string, unknown>,
): Promise<ToolCallResult> {
  return (await client.callTool({ name, arguments: args })) as ToolCallResult;
}

/**
 * The registry must render each seam refusal byte-identically to the seam's
 * own stable message: `no_relationship` through its reason catalog entry,
 * `already_open` through the material display key (a generic reason slug,
 * not this seam's own).
 */
function seamRefusalText(reason: "no_relationship" | "already_open"): string {
  const payload = toolErrorPayloadFromDbError(new MaterialRequestRefusedError(reason));
  if (payload === undefined) throw new Error("unmapped material refusal");
  const rendered = renderToolError(undefined, payload, {
    toolName: "request_material",
    ...(reason === "already_open" && { display: { key: "material_already_open" as const } }),
  });
  expect(rendered).toBe(MATERIAL_REQUEST_REFUSAL_MESSAGES[reason]);
  return rendered;
}

describe("request_material — candidacy anchor", () => {
  it("files an adhoc open request on the pair and notifies the candidate", async () => {
    const { candidate, staff, job, candidacy } = await seedCandidacyPair();
    const { client, close } = await connectedClient();
    try {
      const result = await call(client, "request_material", {
        requesterPersonId: staff.id,
        candidacyId: candidacy.id,
        kind: "portfolio",
        note: "Please send the latest version",
      });
      expect(result.isError).toBeUndefined();
      expect(result.structuredContent).toMatchObject({
        autoAnswered: false,
        notificationsPublished: true,
        request: {
          jobId: job.id,
          origin: "adhoc",
          kind: "portfolio",
          note: "Please send the latest version",
          status: "open",
          resolution: null,
          stage: null,
          resolvedAt: null,
        },
      });
      const deliveries = await t.db.select().from(notificationDeliveries);
      const received = deliveries.filter(
        (row) => row.kind === "material_request_received" && row.channel === "in_app",
      );
      expect(received).toHaveLength(1);
      expect(received[0]).toMatchObject({
        recipientToken: candidate.subjectToken,
        subjectKind: "job",
        subjectRef: job.id,
      });
    } finally {
      await close();
    }
  });

  it("returns the born-fulfilled shape when the record already opens a material to the asker", async () => {
    const { candidate, staff, candidacy } = await seedCandidacyPair();
    await seedMaterial(candidate.id);
    // A visible profile alone cannot open the individual material.
    await grantConsent(t.db, {
      personId: candidate.id,
      actorPersonId: candidate.id,
      granteeOrganizationId: organizationId,
      level: "full",
    });
    const material = first(await t.db.select().from(profileImportSources));
    await grantMaterialShare(t.db, {
      personId: candidate.id,
      actorPersonId: candidate.id,
      materialId: material.id,
      granteeOrganizationId: organizationId,
    });
    const { client, close } = await connectedClient();
    try {
      const result = await call(client, "request_material", {
        requesterPersonId: staff.id,
        candidacyId: candidacy.id,
        kind: "resume",
      });
      expect(result.isError).toBeUndefined();
      expect(result.structuredContent).toMatchObject({
        autoAnswered: true,
        request: { status: "fulfilled", resolution: "delegation" },
      });
      const rows = await t.db.select().from(materialRequests);
      expect(rows).toHaveLength(1);
      expect(rows[0]?.status).toBe("fulfilled");
    } finally {
      await close();
    }
  });

  it("refuses a duplicate open ask with the seam's already_open verbatim, zero writes", async () => {
    const { staff, candidacy } = await seedCandidacyPair();
    const { client, close } = await connectedClient();
    try {
      const args = {
        requesterPersonId: staff.id,
        candidacyId: candidacy.id,
        kind: "resume" as const,
      };
      const filed = await call(client, "request_material", args);
      expect(filed.isError).toBeUndefined();
      const replay = await call(client, "request_material", args);
      expect(replay.isError).toBe(true);
      expect(replay.content[0]?.text).toBe(seamRefusalText("already_open"));
      expect(toolErrorEnvelopeOf(replay)).toMatchObject({
        error: { code: "refused", reason: "already_open" },
      });
      expect(await t.db.select().from(materialRequests)).toHaveLength(1);
    } finally {
      await close();
    }
  });

  it("refuses job_not_published on an UNPUBLISHED job and files NOTHING", async () => {
    const { staff, job, candidacy } = await seedCandidacyPair();
    await t.db.update(jobs).set({ publishedAt: null }).where(eq(jobs.id, job.id));
    const { client, close } = await connectedClient();
    try {
      const result = await call(client, "request_material", {
        requesterPersonId: staff.id,
        candidacyId: candidacy.id,
        kind: "resume",
      });
      expect(result.isError).toBe(true);
      expect(toolErrorEnvelopeOf(result)).toMatchObject({
        error: { code: "refused", reason: "job_not_published" },
      });
      expect(await t.db.select().from(materialRequests)).toHaveLength(0);
    } finally {
      await close();
    }
  });

  it("a nonexistent and a garbage candidacy refuse identically, filing nothing", async () => {
    const { client, close } = await connectedClient();
    try {
      const staff = await seedStaff();
      const nonexistent = await call(client, "request_material", {
        requesterPersonId: staff.id,
        candidacyId: crypto.randomUUID(),
        kind: "resume",
      });
      const garbage = await call(client, "request_material", {
        requesterPersonId: staff.id,
        candidacyId: crypto.randomUUID(),
        kind: "portfolio",
      });
      for (const result of [nonexistent, garbage]) {
        expect(result.isError).toBe(true);
        expect(toolErrorEnvelopeOf(result)).toMatchObject({ error: { code: "not_found" } });
      }
      expect(nonexistent.content[0]?.text).toBe(garbage.content[0]?.text);
      expect(await t.db.select().from(materialRequests)).toHaveLength(0);
    } finally {
      await close();
    }
  });

  it('kind "other" without detail is a caller bug (input refused before any resolution)', async () => {
    const { staff, candidacy } = await seedCandidacyPair();
    const { client, close } = await connectedClient();
    try {
      const result = await call(client, "request_material", {
        requesterPersonId: staff.id,
        candidacyId: candidacy.id,
        kind: "other",
      });
      expect(result.isError).toBe(true);
      expect(await t.db.select().from(materialRequests)).toHaveLength(0);
    } finally {
      await close();
    }
  });

  it("both or neither anchor is a caller bug", async () => {
    const { staff, candidacy } = await seedCandidacyPair();
    const { client, close } = await connectedClient();
    try {
      const neither = await call(client, "request_material", {
        requesterPersonId: staff.id,
        kind: "resume",
      });
      const both = await call(client, "request_material", {
        requesterPersonId: staff.id,
        candidacyId: candidacy.id,
        threadId: crypto.randomUUID(),
        kind: "resume",
      });
      expect(neither.isError).toBe(true);
      expect(both.isError).toBe(true);
    } finally {
      await close();
    }
  });
});

describe("request_material — thread anchor (R10)", () => {
  it("files on a scout pair through the thread anchor with no nomination", async () => {
    const { employer, job, thread } = await seedConversationPair();
    const { client, close } = await connectedClient();
    try {
      const result = await call(client, "request_material", {
        requesterPersonId: employer.id,
        threadId: thread.id,
        kind: "work_history",
      });
      expect(result.isError).toBeUndefined();
      expect(result.structuredContent).toMatchObject({
        autoAnswered: false,
        request: { jobId: job.id, origin: "adhoc", kind: "work_history", status: "open" },
      });
    } finally {
      await close();
    }
  });

  it("a bare conversation without a selection record refuses no_relationship verbatim", async () => {
    const { employer, thread } = await seedBareConversationPair();
    const { client, close } = await connectedClient();
    try {
      const result = await call(client, "request_material", {
        requesterPersonId: employer.id,
        threadId: thread.id,
        kind: "resume",
      });
      expect(result.isError).toBe(true);
      expect(result.content[0]?.text).toBe(seamRefusalText("no_relationship"));
      expect(toolErrorEnvelopeOf(result)).toMatchObject({
        error: { code: "refused", reason: "no_relationship" },
      });
      expect(await t.db.select().from(materialRequests)).toHaveLength(0);
    } finally {
      await close();
    }
  });

  it("another organization's thread refuses like a nonexistent one, filing nothing", async () => {
    const foreign = await seedConversationPair(otherOrganizationId);
    // Own-roster staff on purpose: the axis under test is the foreign THREAD,
    // so the requester must clear the roster fence to reach it.
    const staff = await seedStaff();
    const { client, close } = await connectedClient();
    try {
      const result = await call(client, "request_material", {
        requesterPersonId: staff.id,
        threadId: foreign.thread.id,
        kind: "resume",
      });
      expect(result.isError).toBe(true);
      expect(toolErrorEnvelopeOf(result)).toMatchObject({ error: { code: "not_found" } });
      expect(await t.db.select().from(materialRequests)).toHaveLength(0);
    } finally {
      await close();
    }
  });
});

describe("employer detail reads expose the pair's material state (R4)", () => {
  it("get_pipeline_candidacy carries the request history and the disclosed materials", async () => {
    const { candidate, staff, job, candidacy } = await seedCandidacyPair();
    await seedMaterial(candidate.id, "Resume.pdf");
    const { client, close } = await connectedClient();
    try {
      // File while nothing is recorded open, so the ask stays OPEN — a
      // later recorded opening never retro-answers an already-open row
      // (ADR-0163).
      const filed = await call(client, "request_material", {
        requesterPersonId: staff.id,
        candidacyId: candidacy.id,
        kind: "portfolio",
      });
      expect(filed.isError).toBeUndefined();
      await grantConsent(t.db, {
        personId: candidate.id,
        actorPersonId: candidate.id,
        granteeOrganizationId: organizationId,
        level: "full",
      });
      const material = first(await t.db.select().from(profileImportSources));
      await grantMaterialShare(t.db, {
        personId: candidate.id,
        actorPersonId: candidate.id,
        materialId: material.id,
        granteeOrganizationId: organizationId,
      });
      const detail = await call(client, "get_pipeline_candidacy", { candidacyId: candidacy.id });
      expect(detail.isError).toBeUndefined();
      const view = detail.structuredContent?.candidacy as {
        materialRequests?: Array<Record<string, unknown>>;
        disclosedMaterials?: Array<Record<string, unknown>>;
      };
      expect(view.materialRequests).toHaveLength(1);
      expect(view.materialRequests?.[0]).toMatchObject({
        jobId: job.id,
        kind: "portfolio",
        status: "open",
        resolvedMaterialId: null,
      });
      expect(view.disclosedMaterials).toHaveLength(1);
      expect(view.disclosedMaterials?.[0]).toMatchObject({
        id: material.id,
        kind: "file_document",
        label: "Resume.pdf",
      });
      // The stored-object key never crosses the tool boundary.
      expect(view.disclosedMaterials?.[0]).not.toHaveProperty("ref");
    } finally {
      await close();
    }
  });

  it("get_employer_thread carries the scout pair's history; both fields absent when nothing exists", async () => {
    const { employer, job, thread } = await seedConversationPair();
    const { client, close } = await connectedClient();
    try {
      const before = await call(client, "get_employer_thread", { threadId: thread.id });
      expect(before.isError).toBeUndefined();
      const beforeView = before.structuredContent?.thread as Record<string, unknown>;
      // Relationship exists (the pair's candidacy) but no asks yet —
      // the history is the empty list; nothing is disclosed, so the
      // disclosed field is absent whole (the room's zero-hide posture).
      expect(beforeView.materialRequests).toEqual([]);
      expect(beforeView).not.toHaveProperty("disclosedMaterials");
      const filed = await call(client, "request_material", {
        requesterPersonId: employer.id,
        threadId: thread.id,
        kind: "resume",
      });
      expect(filed.isError).toBeUndefined();
      const after = await call(client, "get_employer_thread", { threadId: thread.id });
      const afterView = after.structuredContent?.thread as {
        materialRequests?: Array<Record<string, unknown>>;
      };
      expect(afterView.materialRequests).toHaveLength(1);
      expect(afterView.materialRequests?.[0]).toMatchObject({
        jobId: job.id,
        kind: "resume",
        status: "open",
      });
    } finally {
      await close();
    }
  });

  it("a bare conversation exposes no materialRequests field at all", async () => {
    const { thread } = await seedBareConversationPair();
    const { client, close } = await connectedClient();
    try {
      const result = await call(client, "get_employer_thread", { threadId: thread.id });
      expect(result.isError).toBeUndefined();
      const view = result.structuredContent?.thread as Record<string, unknown>;
      expect(view).not.toHaveProperty("materialRequests");
    } finally {
      await close();
    }
  });
});

/** A candidate-bound credential context (the OAuth-consent shape). */
function candidateContext(personId: string, scopes: string[] = ["*"]): ToolContext {
  return {
    db: t.db,
    viewer,
    credential: { scopes, personId, realm: "candidate" },
  };
}

// Record the grant for this organization before reading the material.
async function delegateMaterial(candidate: { id: string }, materialId: string): Promise<void> {
  await grantConsent(t.db, {
    personId: candidate.id,
    actorPersonId: candidate.id,
    granteeOrganizationId: organizationId,
    level: "full",
  });
  await grantMaterialShare(t.db, {
    personId: candidate.id,
    actorPersonId: candidate.id,
    materialId,
    granteeOrganizationId: organizationId,
  });
}

describe("list_material_requests (R5)", () => {
  it("pages person-axis newest-first across organizations with the shared cursor convention", async () => {
    const { candidate, staff, job } = await seedCandidacyPair();
    const otherJob = await seedJob(otherOrganizationId, "Other Role");
    await openCandidacyForTest(t.db, { personId: candidate.id, jobId: otherJob.id });
    // Another person's request must never appear.
    const bystander = await seedPerson("Different Candidate");
    await openCandidacyForTest(t.db, { personId: bystander.id, jobId: job.id });
    await fileMaterialRequest(
      t.db,
      viewer,
      { jobId: job.id, personId: bystander.id, kind: "resume" },
      staff.id,
    );
    await fileMaterialRequest(
      t.db,
      viewer,
      { jobId: job.id, personId: candidate.id, kind: "resume" },
      staff.id,
    );
    await fileMaterialRequest(
      t.db,
      viewer,
      { jobId: job.id, personId: candidate.id, kind: "portfolio" },
      staff.id,
    );
    // The other organization's ask comes from its own roster — the seam
    // refuses anyone else (ADR-0185).
    const otherStaff = await seedStaff("Neighboring Assignee", otherOrganizationId);
    await fileMaterialRequest(
      t.db,
      { organizationId: otherOrganizationId },
      { jobId: otherJob.id, personId: candidate.id, kind: "work_history" },
      otherStaff.id,
    );
    const { client, close } = await connectedClient(candidateContext(candidate.id));
    try {
      const page1 = await call(client, "list_material_requests", {
        personId: candidate.id,
        limit: 2,
      });
      expect(page1.isError).toBeUndefined();
      const first_ = page1.structuredContent as {
        requests: Array<Record<string, unknown>>;
        nextCursor: string | null;
      };
      expect(first_.requests).toHaveLength(2);
      // Newest first: the other organization's ask came last.
      expect(first_.requests[0]).toMatchObject({
        kind: "work_history",
        organizationName: "other organization",
        jobTitle: "Other Role",
        status: "open",
        declinedNote: null,
      });
      expect(first_.nextCursor).not.toBeNull();
      const page2 = await call(client, "list_material_requests", {
        personId: candidate.id,
        limit: 2,
        cursor: first_.nextCursor,
      });
      const second = page2.structuredContent as {
        requests: Array<Record<string, unknown>>;
        nextCursor: string | null;
      };
      expect(second.requests).toHaveLength(1);
      expect(second.requests[0]).toMatchObject({ kind: "resume" });
      expect(second.nextCursor).toBeNull();
    } finally {
      await close();
    }
  });

  it("filters by status and never lists through a mismatched persona", async () => {
    const { candidate, staff, job } = await seedCandidacyPair();
    await fileMaterialRequest(
      t.db,
      viewer,
      { jobId: job.id, personId: candidate.id, kind: "resume" },
      staff.id,
    );
    const other = await seedPerson("Different Candidate");
    const { client, close } = await connectedClient(candidateContext(candidate.id));
    try {
      const open = await call(client, "list_material_requests", {
        personId: candidate.id,
        status: "open",
      });
      expect((open.structuredContent as { requests: unknown[] }).requests).toHaveLength(1);
      const declined = await call(client, "list_material_requests", {
        personId: candidate.id,
        status: "declined",
      });
      expect((declined.structuredContent as { requests: unknown[] }).requests).toHaveLength(0);
      const mismatched = await call(client, "list_material_requests", { personId: other.id });
      expect(mismatched.isError).toBe(true);
      expect(toolErrorEnvelopeOf(mismatched)).toMatchObject({
        error: { code: "forbidden", reason: "persona_mismatch" },
      });
    } finally {
      await close();
    }
  });
});

describe("share_material — the material arm is the person's explicit grant", () => {
  it("fulfills when the record already opens the material — the explicit grant lands beside the recorded opening", async () => {
    const { candidate, staff, job } = await seedCandidacyPair();
    const material = await seedMaterial(candidate.id);
    // File while nothing is recorded open (open row), then record the
    // opening — the share verb then executes what the record already says.
    const filed = await fileMaterialRequest(
      t.db,
      viewer,
      { jobId: job.id, personId: candidate.id, kind: "resume" },
      staff.id,
    );
    await delegateMaterial(candidate, material.id);
    const { client, close } = await connectedClient(candidateContext(candidate.id));
    try {
      const result = await call(client, "share_material", {
        personId: candidate.id,
        requestId: filed.request.id,
        materialId: material.id,
      });
      expect(result.isError).toBeUndefined();
      expect(result.structuredContent).toMatchObject({
        notificationsPublished: true,
        request: { status: "fulfilled", resolution: "grant", resolvedMaterialId: material.id },
      });
      // The person's list carries the id plus the material's current label;
      // the employer's pair read carries the id (the label rides
      // disclosedMaterials there).
      const list = await call(client, "list_material_requests", { personId: candidate.id });
      expect((list.structuredContent as { requests: unknown[] }).requests[0]).toMatchObject({
        id: filed.request.id,
        resolvedMaterialId: material.id,
        resolvedMaterialLabel: "resume.pdf",
      });
      // The answer landed as the ordinary company_granted consent event —
      // appended beside the standing recorded opening (append-only stream;
      // the fold makes the two identical in state).
      const events = await t.db.select().from(materialConsentRecords);
      expect(
        events.filter(
          (event) => event.kind === "company_granted" && event.materialId === material.id,
        ),
      ).toHaveLength(2);
      // The employer-side resolved receipt reached the filing staff member.
      const resolved = (await t.db.select().from(notificationDeliveries)).filter(
        (row) => row.kind === "material_request_resolved" && row.channel === "in_app",
      );
      expect(resolved).toHaveLength(1);
      expect(resolved[0]?.recipientToken).toBe(staff.subjectToken);
    } finally {
      await close();
    }
  });

  it("AC1: a closed record does not refuse — the answer is the same company_granted row the decisions page writes", async () => {
    const { candidate, staff, job } = await seedCandidacyPair();
    const material = await seedMaterial(candidate.id);
    const other = await seedMaterial(candidate.id, "portfolio.pdf");
    // Policy stays private and nothing is recorded open: the person's AI
    // answers anyway, because the answer IS the person's explicit grant
    // (`docs/product-canon.md` §2/§5/§6 — the screen's move, the same meaning).
    const filed = await fileMaterialRequest(
      t.db,
      viewer,
      { jobId: job.id, personId: candidate.id, kind: "resume" },
      staff.id,
    );
    const byHand = await fileMaterialRequest(
      t.db,
      viewer,
      { jobId: job.id, personId: candidate.id, kind: "portfolio" },
      staff.id,
    );
    const { client, close } = await connectedClient(candidateContext(candidate.id));
    try {
      const result = await call(client, "share_material", {
        personId: candidate.id,
        requestId: filed.request.id,
        materialId: material.id,
      });
      expect(result.isError).toBeUndefined();
      expect(result.structuredContent).toMatchObject({
        notificationsPublished: true,
        request: { status: "fulfilled", resolution: "grant", resolvedMaterialId: material.id },
      });
      const list = await call(client, "list_material_requests", { personId: candidate.id });
      expect(
        (list.structuredContent as { requests: Array<Record<string, unknown>> }).requests.find(
          (row) => row.id === filed.request.id,
        ),
      ).toMatchObject({ status: "fulfilled", resolution: "grant" });
      // The employer-side resolved receipt reached the filing staff member.
      const resolved = (await t.db.select().from(notificationDeliveries)).filter(
        (row) => row.kind === "material_request_resolved" && row.channel === "in_app",
      );
      expect(resolved).toHaveLength(1);
      expect(resolved[0]?.recipientToken).toBe(staff.subjectToken);

      // The same ask answered by hand — the decisions page's own choke —
      // writes a row of the same shape: the two faces share one writer.
      await fulfillMaterialRequestByGrant(t.db, {
        requestId: byHand.request.id,
        actorPersonId: candidate.id,
        sourceId: other.id,
      });
      const events = await t.db.select().from(materialConsentRecords);
      const shape = (materialId: string) =>
        events
          .filter((event) => event.materialId === materialId)
          .map((event) => ({
            kind: event.kind,
            granteeOrganizationId: event.granteeOrganizationId,
            grantTrigger: event.grantTrigger,
          }));
      expect(shape(material.id)).toEqual([
        { kind: "company_granted", granteeOrganizationId: organizationId, grantTrigger: "request" },
      ]);
      expect(shape(other.id)).toEqual(shape(material.id));
    } finally {
      await close();
    }
  });

  it("AC2: a policy whose milestone the pair has not reached does not refuse — under whole-profile full the grant is also the opening", async () => {
    const { candidate, staff, job, candidacy } = await seedCandidacyPair();
    const material = await seedMaterial(candidate.id);
    const filed = await fileMaterialRequest(
      t.db,
      viewer,
      { jobId: job.id, personId: candidate.id, kind: "resume" },
      staff.id,
    );
    // Whole-profile full, but the policy asks for interview_passed while the
    // applied pair has only reached match — the policy is not read: the
    // explicit answer opens the material now.
    await grantConsent(t.db, {
      personId: candidate.id,
      actorPersonId: candidate.id,
      granteeOrganizationId: organizationId,
      level: "full",
    });
    await setMaterialDisclosurePolicy(t.db, {
      personId: candidate.id,
      actorPersonId: candidate.id,
      materialId: material.id,
      policy: "on_interview_passed",
    });
    const { client, close } = await connectedClient(candidateContext(candidate.id));
    try {
      const result = await call(client, "share_material", {
        personId: candidate.id,
        requestId: filed.request.id,
        materialId: material.id,
      });
      expect(result.isError).toBeUndefined();
      expect(result.structuredContent).toMatchObject({
        request: { status: "fulfilled", resolution: "grant", resolvedMaterialId: material.id },
      });
      expect(
        (await t.db.select().from(materialConsentRecords)).filter(
          (event) => event.kind === "company_granted" && event.materialId === material.id,
        ),
      ).toHaveLength(1);
      // The R3 floor: under whole-profile full the grant writes its `opened`
      // receipt, and the employer's pair read now lists the material.
      const receipts = await t.db.select().from(disclosureEvents);
      expect(receipts).toHaveLength(1);
      expect(receipts[0]).toMatchObject({
        granteeOrganizationId: organizationId,
        materialId: material.id,
        materialAction: "opened",
      });
    } finally {
      await close();
    }
    const employer = await connectedClient();
    try {
      const detail = await call(employer.client, "get_pipeline_candidacy", {
        candidacyId: candidacy.id,
      });
      const view = detail.structuredContent?.candidacy as {
        disclosedMaterials?: Array<Record<string, unknown>>;
      };
      expect(view.disclosedMaterials).toHaveLength(1);
      expect(view.disclosedMaterials?.[0]).toMatchObject({ id: material.id });
    } finally {
      await employer.close();
    }
  });

  it("AC3: the person's own earlier withdrawal does not refuse — the answer appends over it and the fold reads granted", async () => {
    const { candidate, staff, job } = await seedCandidacyPair();
    const material = await seedMaterial(candidate.id);
    const filed = await fileMaterialRequest(
      t.db,
      viewer,
      { jobId: job.id, personId: candidate.id, kind: "resume" },
      staff.id,
    );
    await delegateMaterial(candidate, material.id);
    await withdrawMaterialShare(t.db, {
      personId: candidate.id,
      actorPersonId: candidate.id,
      materialId: material.id,
      granteeOrganizationId: organizationId,
    });
    expect(await listMaterialShareStatesForPair(t.db, viewer, candidate.id)).toMatchObject([
      { id: material.id, state: "withdrawn" },
    ]);
    const { client, close } = await connectedClient(candidateContext(candidate.id));
    try {
      const result = await call(client, "share_material", {
        personId: candidate.id,
        requestId: filed.request.id,
        materialId: material.id,
      });
      expect(result.isError).toBeUndefined();
      expect(result.structuredContent).toMatchObject({
        request: { status: "fulfilled", resolution: "grant", resolvedMaterialId: material.id },
      });
      // Explicit means explicit: the stream's latest event is now the
      // answer's grant, so the person's own fold reopens the material.
      expect((await t.db.select().from(materialConsentRecords)).map((event) => event.kind)).toEqual(
        ["company_granted", "company_withdrawn", "company_granted"],
      );
      expect(await listMaterialShareStatesForPair(t.db, viewer, candidate.id)).toMatchObject([
        { id: material.id, state: "granted" },
      ]);
    } finally {
      await close();
    }
  });

  it("a foreign material and a garbage id refuse as one not_found; a foreign person refuses not_self", async () => {
    const { candidate, staff, job } = await seedCandidacyPair();
    const stranger = await seedPerson("Different Candidate");
    const strangersMaterial = await seedMaterial(stranger.id);
    const filed = await fileMaterialRequest(
      t.db,
      viewer,
      { jobId: job.id, personId: candidate.id, kind: "resume" },
      staff.id,
    );
    const { client, close } = await connectedClient(candidateContext(candidate.id));
    try {
      const foreign = await call(client, "share_material", {
        personId: candidate.id,
        requestId: filed.request.id,
        materialId: strangersMaterial.id,
      });
      const garbage = await call(client, "share_material", {
        personId: candidate.id,
        requestId: filed.request.id,
        materialId: crypto.randomUUID(),
      });
      for (const result of [foreign, garbage]) {
        expect(result.isError).toBe(true);
        expect(toolErrorEnvelopeOf(result)).toMatchObject({ error: { code: "not_found" } });
      }
      expect(foreign.content[0]?.text).toBe(garbage.content[0]?.text);
    } finally {
      await close();
    }
    // The asked person's OWN credential is the only one that resolves past
    // not_self — a different bound person on the same request refuses typed.
    const strangerClient = await connectedClient(candidateContext(stranger.id));
    try {
      const notSelf = await call(strangerClient.client, "share_material", {
        personId: stranger.id,
        requestId: filed.request.id,
        materialId: strangersMaterial.id,
      });
      expect(notSelf.isError).toBe(true);
      expect(toolErrorEnvelopeOf(notSelf)).toMatchObject({
        error: { code: "refused", reason: "not_self" },
      });
      expect(notSelf.content[0]?.text).toBe(MATERIAL_REQUEST_REFUSAL_MESSAGES.not_self);
    } finally {
      await strangerClient.close();
    }
  });

  it("a refused registration refuses as the same not_found and writes nothing; a failed import that kept its original shares", async () => {
    const { candidate, staff, job } = await seedCandidacyPair();
    const refused = first(
      await t.db
        .insert(profileImportSources)
        .values({
          personId: candidate.id,
          kind: "file_document",
          ref: "inline:rirekisho-noext",
          label: "rirekisho-noext",
          status: "failed",
          error: "unsupported_format",
        })
        .returning(),
    );
    const kept = first(
      await t.db
        .insert(profileImportSources)
        .values({
          personId: candidate.id,
          kind: "file_document",
          ref: "imports/test/portfolio.txt",
          label: "portfolio.txt",
          status: "failed",
          error: "no_extractable_content",
        })
        .returning(),
    );
    const filed = await fileMaterialRequest(
      t.db,
      viewer,
      { jobId: job.id, personId: candidate.id, kind: "resume" },
      staff.id,
    );
    const requestRow = async () =>
      first(
        await t.db.select().from(materialRequests).where(eq(materialRequests.id, filed.request.id)),
      );
    const { client, close } = await connectedClient(candidateContext(candidate.id));
    try {
      const args = { personId: candidate.id, requestId: filed.request.id };
      const turnedAway = await call(client, "share_material", { ...args, materialId: refused.id });
      const garbage = await call(client, "share_material", {
        ...args,
        materialId: crypto.randomUUID(),
      });
      expect(turnedAway.isError).toBe(true);
      expect(toolErrorEnvelopeOf(turnedAway)).toMatchObject({ error: { code: "not_found" } });
      expect(turnedAway.content[0]?.text).toBe(garbage.content[0]?.text);
      expect(await t.db.select().from(materialConsentRecords)).toHaveLength(0);
      expect(await requestRow()).toMatchObject({
        status: "open",
        resolution: null,
        resolvedMaterialId: null,
      });

      const shared = await call(client, "share_material", { ...args, materialId: kept.id });
      expect(shared.isError).toBeFalsy();
      expect(await requestRow()).toMatchObject({
        status: "fulfilled",
        resolution: "grant",
        resolvedMaterialId: kept.id,
      });
    } finally {
      await close();
    }
  });
});

function expectAlreadyResolvedRefusal(replay: ToolCallResult) {
  expect(replay.isError).toBe(true);
  expect(toolErrorEnvelopeOf(replay)).toMatchObject({
    error: { code: "refused", reason: "already_resolved" },
  });
  expect(replay.content[0]?.text).toBe(MATERIAL_REQUEST_REFUSAL_MESSAGES.already_resolved);
}

describe("decline_material_request (R7)", () => {
  it("declines immediately, persists the note, writes no consent event, and surfaces on both reads", async () => {
    const { candidate, staff, job, candidacy } = await seedCandidacyPair();
    const filed = await fileMaterialRequest(
      t.db,
      viewer,
      { jobId: job.id, personId: candidate.id, kind: "portfolio" },
      staff.id,
    );
    const { client, close } = await connectedClient(candidateContext(candidate.id));
    try {
      const result = await call(client, "decline_material_request", {
        personId: candidate.id,
        requestId: filed.request.id,
        note: "This version is in preparation",
      });
      expect(result.isError).toBeUndefined();
      expect(result.structuredContent).toMatchObject({
        notificationsPublished: true,
        request: {
          status: "declined",
          resolution: null,
          declinedNote: "This version is in preparation",
        },
      });
      // Fail-safe direction: NO consent event exists.
      expect(await t.db.select().from(materialConsentRecords)).toHaveLength(0);
      // The employer-side receipt fired to the filing staff member.
      const resolved = (await t.db.select().from(notificationDeliveries)).filter(
        (row) => row.kind === "material_request_resolved" && row.channel === "in_app",
      );
      expect(resolved).toHaveLength(1);
      expect(resolved[0]?.recipientToken).toBe(staff.subjectToken);
      // R5: the person's own list carries the note.
      const list = await call(client, "list_material_requests", { personId: candidate.id });
      const rows = (list.structuredContent as { requests: Array<Record<string, unknown>> })
        .requests;
      expect(rows[0]).toMatchObject({
        status: "declined",
        declinedNote: "This version is in preparation",
      });
      // A replay refuses already_resolved with the seam's message.
      const replay = await call(client, "decline_material_request", {
        personId: candidate.id,
        requestId: filed.request.id,
      });
      expectAlreadyResolvedRefusal(replay);
    } finally {
      await close();
    }
    // R4: the employer detail read shows the visible decline + its note.
    const employer = await connectedClient();
    try {
      const detail = await call(employer.client, "get_pipeline_candidacy", {
        candidacyId: candidacy.id,
      });
      const view = detail.structuredContent?.candidacy as {
        materialRequests?: Array<Record<string, unknown>>;
      };
      expect(view.materialRequests?.[0]).toMatchObject({
        status: "declined",
        declinedNote: "This version is in preparation",
      });
    } finally {
      await employer.close();
    }
  });
});

describe("the subject arm of share_material (the name and contact asks answered as the person)", () => {
  async function closeName(candidate: { id: string }): Promise<void> {
    await setDisclosurePolicy(t.db, {
      personId: candidate.id,
      actorPersonId: candidate.id,
      subject: "identity",
      policy: "private",
    });
    // Applying under on_match already opened the name — the person's own
    // withdrawal closes it again (the explicit act automation never passes).
    await withdrawConsent(t.db, {
      personId: candidate.id,
      actorPersonId: candidate.id,
      granteeOrganizationId: organizationId,
    });
  }

  /** The sign-in email doubles as the contact email (D-005); the verified number is planted directly. */
  async function registerChannel(
    personId: string,
    subject: "email" | "phone",
    contactUse = true,
  ): Promise<void> {
    await t.db
      .update(persons)
      .set(
        subject === "email"
          ? { email: "kouho-taro@example.com" }
          : { phone: "+818012345678", phoneContactUse: contactUse },
      )
      .where(eq(persons.id, personId));
  }

  async function fileSubjectAsk(
    candidate: { id: string },
    staff: { id: string },
    job: { id: string },
    kind: "identity" | "email" | "phone",
  ) {
    const filed = await fileMaterialRequest(
      t.db,
      viewer,
      { jobId: job.id, personId: candidate.id, kind },
      staff.id,
    );
    expect(filed.request.status).toBe("open");
    return filed.request;
  }

  async function resolvedNotifications() {
    return (await t.db.select().from(notificationDeliveries)).filter(
      (row) => row.kind === "material_request_resolved" && row.channel === "in_app",
    );
  }

  async function requestRow(id: string) {
    return first(await t.db.select().from(materialRequests).where(eq(materialRequests.id, id)));
  }

  it("request_material takes material kinds only — a name is asked by a human hand, never by the employer agent", async () => {
    const { staff, candidacy } = await seedCandidacyPair();
    const { client, close } = await connectedClient();
    try {
      const result = await call(client, "request_material", {
        requesterPersonId: staff.id,
        candidacyId: candidacy.id,
        kind: "identity",
      });
      expect(result.isError).toBe(true);
      expect(await t.db.select().from(materialRequests)).toHaveLength(0);
    } finally {
      await close();
    }
  });

  it("AC1: subject identity resolves fulfilled/grant with no material, and the list says so", async () => {
    const { candidate, staff, job } = await seedCandidacyPair();
    await closeName(candidate);
    const request = await fileSubjectAsk(candidate, staff, job, "identity");
    const { client, close } = await connectedClient(candidateContext(candidate.id));
    try {
      const shared = await call(client, "share_material", {
        personId: candidate.id,
        requestId: request.id,
        subject: "identity",
      });
      expect(shared.isError).toBeUndefined();
      expect(shared.structuredContent).toMatchObject({
        request: {
          id: request.id,
          kind: "identity",
          status: "fulfilled",
          resolution: "grant",
          resolvedMaterialId: null,
        },
        notificationsPublished: true,
      });
      const after = await t.db.select().from(consentRecords);

      const list = await call(client, "list_material_requests", { personId: candidate.id });
      expect(list.isError).toBeUndefined();
      const rows = (list.structuredContent as { requests: Array<Record<string, unknown>> })
        .requests;
      expect(rows).toHaveLength(1);
      expect(rows[0]).toMatchObject({
        id: request.id,
        kind: "identity",
        status: "fulfilled",
        resolution: "grant",
        resolvedMaterialId: null,
      });

      // AC5: the one-shot stamp — a replay refuses typed with zero writes.
      const again = await call(client, "share_material", {
        personId: candidate.id,
        requestId: request.id,
        subject: "identity",
      });
      expect(again.isError).toBe(true);
      expect(toolErrorEnvelopeOf(again)).toMatchObject({
        error: { code: "refused", reason: "already_resolved" },
      });
      expect(await t.db.select().from(consentRecords)).toHaveLength(after.length);
    } finally {
      await close();
    }
  });

  it.each(["email"] as const)(
    "AC2: subject %s resolves fulfilled/grant under private",
    async (subject) => {
      const { candidate, staff, job } = await seedCandidacyPair();
      await registerChannel(candidate.id, subject);
      await setDisclosurePolicy(t.db, {
        personId: candidate.id,
        actorPersonId: candidate.id,
        subject,
        policy: "private",
      });
      const request = await fileSubjectAsk(candidate, staff, job, subject);
      const { client, close } = await connectedClient(candidateContext(candidate.id));
      try {
        const shared = await call(client, "share_material", {
          personId: candidate.id,
          requestId: request.id,
          subject,
        });
        expect(shared.isError).toBeUndefined();
        expect(shared.structuredContent).toMatchObject({
          request: {
            id: request.id,
            kind: subject,
            status: "fulfilled",
            resolution: "grant",
            resolvedMaterialId: null,
          },
          notificationsPublished: true,
        });
        expect(await resolvedNotifications()).toHaveLength(1);
        expect(await requestRow(request.id)).toMatchObject({
          status: "fulfilled",
          resolution: "grant",
        });
      } finally {
        await close();
      }
    },
  );

  it("AC4: the subject arm is gated by material:write alone; another bound person refuses not_self and a garbage id not_found, all with zero writes", async () => {
    const { candidate, staff, job } = await seedCandidacyPair();
    await closeName(candidate);
    const request = await fileSubjectAsk(candidate, staff, job, "identity");
    const consentBefore = (await t.db.select().from(consentRecords)).length;

    const readOnly = await connectedClient(candidateContext(candidate.id, ["material:read"]));
    try {
      const forbidden = await call(readOnly.client, "share_material", {
        personId: candidate.id,
        requestId: request.id,
        subject: "identity",
      });
      expect(forbidden.isError).toBe(true);
      expect(toolErrorEnvelopeOf(forbidden)).toMatchObject({
        error: { code: "forbidden", reason: "insufficient_scope" },
      });
    } finally {
      await readOnly.close();
    }

    // The asked person's OWN credential is the only one that resolves past
    // not_self — another bound person on the same request refuses typed
    // (never not_found: the row exists, and it is not theirs).
    const stranger = await seedPerson("Different Candidate");
    const strangerClient = await connectedClient(candidateContext(stranger.id));
    try {
      const notSelf = await call(strangerClient.client, "share_material", {
        personId: stranger.id,
        requestId: request.id,
        subject: "identity",
      });
      expect(notSelf.isError).toBe(true);
      expect(toolErrorEnvelopeOf(notSelf)).toMatchObject({
        error: { code: "refused", reason: "not_self" },
      });
      expect(notSelf.content[0]?.text).toBe(MATERIAL_REQUEST_REFUSAL_MESSAGES.not_self);
    } finally {
      await strangerClient.close();
    }

    const { client, close } = await connectedClient(candidateContext(candidate.id));
    try {
      const garbage = await call(client, "share_material", {
        personId: candidate.id,
        requestId: crypto.randomUUID(),
        subject: "identity",
      });
      expect(garbage.isError).toBe(true);
      expect(toolErrorEnvelopeOf(garbage)).toMatchObject({ error: { code: "not_found" } });
    } finally {
      await close();
    }
    expect(await t.db.select().from(consentRecords)).toHaveLength(consentBefore);
    expect(await requestRow(request.id)).toMatchObject({ status: "open" });
  });

  it("AC6: both arms or neither is a caller bug — isError with zero writes", async () => {
    const { candidate, staff, job } = await seedCandidacyPair();
    await closeName(candidate);
    const material = await seedMaterial(candidate.id);
    const request = await fileSubjectAsk(candidate, staff, job, "identity");
    const consentBefore = (await t.db.select().from(consentRecords)).length;
    const { client, close } = await connectedClient(candidateContext(candidate.id));
    try {
      const both = await call(client, "share_material", {
        personId: candidate.id,
        requestId: request.id,
        materialId: material.id,
        subject: "identity",
      });
      const neither = await call(client, "share_material", {
        personId: candidate.id,
        requestId: request.id,
      });
      for (const result of [both, neither]) {
        expect(result.isError).toBe(true);
        expect(result.content[0]?.text).toContain("exactly one of materialId or subject");
      }
      expect(await t.db.select().from(consentRecords)).toHaveLength(consentBefore);
      expect(await t.db.select().from(materialConsentRecords)).toHaveLength(0);
      expect(await requestRow(request.id)).toMatchObject({ status: "open" });
    } finally {
      await close();
    }
  });

  it("AC7: an arm that is not the row's kind refuses subject_mismatch with zero writes, in both directions", async () => {
    const { candidate, staff, job } = await seedCandidacyPair();
    await closeName(candidate);
    const material = await seedMaterial(candidate.id);
    const identityAsk = await fileSubjectAsk(candidate, staff, job, "identity");
    const emailAsk = await fileSubjectAsk(candidate, staff, job, "email");
    const materialAsk = await fileMaterialRequest(
      t.db,
      viewer,
      { jobId: job.id, personId: candidate.id, kind: "resume" },
      staff.id,
    );
    const consentBefore = (await t.db.select().from(consentRecords)).length;
    const { client, close } = await connectedClient(candidateContext(candidate.id));
    try {
      const materialRowAsName = await call(client, "share_material", {
        personId: candidate.id,
        requestId: materialAsk.request.id,
        subject: "identity",
      });
      const nameRowAsEmail = await call(client, "share_material", {
        personId: candidate.id,
        requestId: identityAsk.id,
        subject: "email",
      });
      const nameRowAsMaterial = await call(client, "share_material", {
        personId: candidate.id,
        requestId: identityAsk.id,
        materialId: material.id,
      });
      const emailRowAsMaterial = await call(client, "share_material", {
        personId: candidate.id,
        requestId: emailAsk.id,
        materialId: material.id,
      });
      for (const result of [
        materialRowAsName,
        nameRowAsEmail,
        nameRowAsMaterial,
        emailRowAsMaterial,
      ]) {
        expect(result.isError).toBe(true);
        expect(toolErrorEnvelopeOf(result)).toMatchObject({
          error: { code: "refused", reason: "subject_mismatch" },
        });
        expect(result.content[0]?.text).toContain("list_material_requests");
      }
      expect(await t.db.select().from(consentRecords)).toHaveLength(consentBefore);
      expect(await t.db.select().from(contactShareRecords)).toHaveLength(0);
      expect(await t.db.select().from(materialConsentRecords)).toHaveLength(0);
      expect(await requestRow(identityAsk.id)).toMatchObject({ status: "open" });
      expect(await requestRow(emailAsk.id)).toMatchObject({ status: "open" });
      expect(await requestRow(materialAsk.request.id)).toMatchObject({ status: "open" });

      // Declining a subject row stays decline_material_request, no consent move.
      const declined = await call(client, "decline_material_request", {
        personId: candidate.id,
        requestId: identityAsk.id,
      });
      expect(declined.isError).toBeUndefined();
      expect(declined.structuredContent).toMatchObject({
        request: { kind: "identity", status: "declined", resolution: null },
      });
      expect(await t.db.select().from(consentRecords)).toHaveLength(consentBefore);
    } finally {
      await close();
    }
  });

  // The two contact subtypes share one lane in the choke, which shares the
  // ROW's channel: without the exact match a mis-declared subject would
  // silently hand over the other channel. Both channels are registered so a
  // pass would actually write.
  it.each([
    { declared: "email", actual: "phone" },
    { declared: "phone", actual: "email" },
  ] as const)(
    "AC7: subject $declared over a $actual row refuses subject_mismatch with zero writes and the row open",
    async ({ declared, actual }) => {
      const { candidate, staff, job } = await seedCandidacyPair();
      await registerChannel(candidate.id, "email");
      await registerChannel(candidate.id, "phone");
      const request = await fileSubjectAsk(candidate, staff, job, actual);
      const consentBefore = (await t.db.select().from(consentRecords)).length;
      const { client, close } = await connectedClient(candidateContext(candidate.id));
      try {
        const refused = await call(client, "share_material", {
          personId: candidate.id,
          requestId: request.id,
          subject: declared,
        });
        expect(refused.isError).toBe(true);
        expect(toolErrorEnvelopeOf(refused)).toMatchObject({
          error: { code: "refused", reason: "subject_mismatch" },
        });
        expect(refused.content[0]?.text).toContain("list_material_requests");
        expect(await t.db.select().from(contactShareRecords)).toHaveLength(0);
        expect(await t.db.select().from(materialConsentRecords)).toHaveLength(0);
        expect(await t.db.select().from(consentRecords)).toHaveLength(consentBefore);
        expect(await resolvedNotifications()).toHaveLength(0);
        expect(await requestRow(request.id)).toMatchObject({ status: "open", resolution: null });

        // The row's own kind still passes — the guard refuses the mismatch, not the row.
        const passed = await call(client, "share_material", {
          personId: candidate.id,
          requestId: request.id,
          subject: actual,
        });
        expect(passed.isError).toBeUndefined();
        expect(passed.structuredContent).toMatchObject({
          request: { id: request.id, kind: actual, status: "fulfilled", resolution: "grant" },
        });
        const ledger = await t.db.select().from(contactShareRecords);
        expect(ledger).toHaveLength(1);
        expect(ledger[0]).toMatchObject({ subject: actual, grantTrigger: "request" });
      } finally {
        await close();
      }
    },
  );
});

import type { CandidateProfile } from "@matchwire/schema";
import { staffRecordViewer } from "./person-record-visibility";
import { eq } from "drizzle-orm";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { answerAgreement, recordAgreement } from "./agreements";
import { ensureCandidacyCore, transitionCandidacy } from "./candidacies";
import { grantConsent, withdrawConsent } from "./consent";
import { setDisclosurePolicy } from "./disclosure-policy";
import { cancelInterviewSlot, confirmInterviewSlot, proposeInterviewSlot } from "./interview-slots";
import {
  discloseableMaterialIds,
  getMaterialDisclosureOverviewForPerson,
  getMaterialPrivacySummaryForPerson,
  grantMaterialShare,
  listDisclosedMaterialsForOrganization,
  MaterialConsentRefusedError,
  recordMaterialAccess,
  recordSharingEndMaterialClosures,
  setMaterialDisclosurePolicy,
  withdrawMaterialShare,
} from "./material-disclosure";
import {
  deleteImportSource,
  markImportSourceDrafted,
  markImportSourceFailed,
  markImportSourceProcessing,
  markImportSourceStage,
  markImportSourceThumbnailFailed,
  markImportSourceThumbnailProcessing,
  markImportSourceThumbnailReady,
  resolveImportDraftEntries,
  retryImportSource,
} from "./profile-import-sources";
import {
  declineMaterialRequest,
  fileMaterialRequest,
  fulfillContactRequestByGrant,
  fulfillIdentityRequestByGrant,
  fulfillMaterialRequestByGrant,
  getDisclosureBoundary,
  getDisclosureBoundaryForPerson,
  listMaterialRequestHistoryForPerson,
  listMaterialRequestsForPair,
  listMaterialRequestsForSeat,
  listMaterialRequestsPage,
  listMaterialShareStatesForPair,
  MaterialRequestRefusedError,
  pairHasMaterialRelationship,
  seatHasMaterialRelationship,
  summarizePairMaterialStatusForJob,
} from "./material-requests";
import { findOpenThreadForPair } from "./messaging";
import { removeOrgMember } from "./org";
import {
  consentRecords,
  contactShareRecords,
  disclosureEvents,
  disclosurePolicyRecords,
  jobs,
  materialConsentRecords,
  materialRequests,
  notificationDeliveries,
  organizations,
  orgMemberships,
  type Person,
  persons,
  profileImportSources,
} from "./schema";
import { seatColumns } from "./seat";
import {
  createTestDb,
  first,
  type TestDb,
  truncateAll,
  openCandidacyForTest,
  reachMutualForTest,
  seedInterviewSlotForTest,
} from "./testing/harness";
import { withTransaction } from "./transaction";
import { CANDIDATE_PROFILE_VERSION, JOB_POSTING_VERSION } from "@matchwire/schema";

const resume = { schemaVersion: CANDIDATE_PROFILE_VERSION, basics: { name: "Test Person" } };

const daysFromNow = (days: number) => new Date(Date.now() + days * 24 * 60 * 60 * 1000);

let t: TestDb;
let organizationId: string;
let otherOrganizationId: string;
let candidate: Person;
let staff: Person;
let jobId: string;
let materialId: string;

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
    await t.db.insert(organizations).values({ name: "Hiring Ltd." }).returning(),
  ).id;
  otherOrganizationId = first(
    await t.db.insert(organizations).values({ name: "Neighbor Ltd." }).returning(),
  ).id;
  candidate = await seedPerson("Taro Candidate");
  staff = await seedPerson("Hana Staff");
  await t.db.insert(orgMemberships).values({ organizationId, personId: staff.id, role: "admin" });
  jobId = await seedJob([]);
  materialId = await seedMaterial(candidate.id);
});

async function seedPerson(name: string): Promise<Person> {
  return first(
    await t.db
      .insert(persons)
      .values({ name, resume: resume as CandidateProfile })
      .returning(),
  );
}

async function seedJob(
  materialRequirements: Array<{
    kind: "work_history" | "resume" | "portfolio" | "other";
    detail?: string;
    stage: "match" | "scheduling" | "interview_passed";
    necessity: "required" | "optional";
  }>,
): Promise<string> {
  return first(
    await t.db
      .insert(jobs)
      .values({
        organizationId,
        title: "Founding Engineer",
        posting: {
          schemaVersion: JOB_POSTING_VERSION,
          title: "Founding Engineer",
          description: "Build the marketplace.",
          hiringOrganization: { name: "matchwire" },
          ...(materialRequirements.length > 0 && { materialRequirements }),
          // biome-ignore lint/suspicious/noExplicitAny: partial posting fixture (the jsonb column is the lock, Zod gates the writers)
        } as any,
        publishedAt: new Date(),
      })
      .returning(),
  ).id;
}

async function seedMaterial(personId: string): Promise<string> {
  return first(
    await t.db
      .insert(profileImportSources)
      .values({
        personId,
        kind: "file_document",
        ref: "imports/test/resume.pdf",
        label: "Resume.pdf",
        status: "drafted",
      })
      .returning(),
  ).id;
}

async function setPolicy(
  policy: "private" | "on_match" | "on_scheduling" | "on_interview_passed",
  target = materialId,
): Promise<void> {
  await setMaterialDisclosurePolicy(t.db, {
    personId: candidate.id,
    actorPersonId: candidate.id,
    materialId: target,
    policy,
  });
}

/** Whole-profile full toward the employer org (the R3 floor). */
async function grantFullVisibility(): Promise<void> {
  await grantConsent(t.db, {
    personId: candidate.id,
    actorPersonId: candidate.id,
    granteeOrganizationId: organizationId,
    level: "full",
  });
}

/**
 * The simplest relationship container: the record on the job, with the
 * pair's mutual reach (the match milestone's fire point) behind it.
 */
async function apply(targetJobId = jobId) {
  const opened = await openCandidacyForTest(t.db, { personId: candidate.id, jobId: targetJobId });
  await reachMutualForTest(t.db, {
    personId: candidate.id,
    jobId: targetJobId,
    employerToken: staff.subjectToken,
  });
  return opened;
}

async function requestRows() {
  return await t.db.select().from(materialRequests);
}

async function inAppNotifications(kind: string) {
  return (await t.db.select().from(notificationDeliveries)).filter(
    (row) => row.kind === kind && row.channel === "in_app",
  );
}

async function consentEvents() {
  return await t.db.select().from(materialConsentRecords);
}

async function expectRefusal(
  promise: Promise<unknown>,
  reason: string,
  label?: string,
): Promise<void> {
  const error = await promise.then(
    () => undefined,
    (e: unknown) => e,
  );
  expect(error, label).toBeInstanceOf(MaterialRequestRefusedError);
  expect((error as MaterialRequestRefusedError).reason, label).toBe(reason);
}

describe("fileMaterialRequest — the adhoc hand (AC2, AC3, AC9)", () => {
  it("beyond the delegation: files an open row and notifies material_request_received (AC9)", async () => {
    await apply();
    // policy stays private — nothing delegated.
    const result = await fileMaterialRequest(
      t.db,
      context(),
      { jobId, personId: candidate.id, kind: "portfolio", note: "Please send the latest version" },
      staff.id,
    );
    expect(result.autoAnswered).toBe(false);
    expect(result.request).toMatchObject({
      origin: "adhoc",
      kind: "portfolio",
      status: "open",
      note: "Please send the latest version",
      stage: null,
      requestedByPersonId: staff.id,
    });
    const received = await inAppNotifications("material_request_received");
    expect(received).toHaveLength(1);
    expect(received[0]).toMatchObject({
      recipientToken: candidate.subjectToken,
      addressedTo: "candidate",
      subjectKind: "job",
      subjectRef: jobId,
    });
    expect(await inAppNotifications("material_request_answered")).toHaveLength(0);
  });

  it("within the delegation: the row is BORN fulfilled/delegation and notifies material_request_answered only (AC9)", async () => {
    await grantFullVisibility();
    await setPolicy("on_match");
    await apply(); // reach = match ≥ boundary(match)
    const result = await fileMaterialRequest(
      t.db,
      context(),
      { jobId, personId: candidate.id, kind: "resume" },
      staff.id,
    );
    expect(result.autoAnswered).toBe(true);
    expect(result.request).toMatchObject({
      status: "fulfilled",
      resolution: "delegation",
      resolvedMaterialId: null,
    });
    expect(result.request.resolvedAt).not.toBeNull();
    const answered = await inAppNotifications("material_request_answered");
    expect(answered).toHaveLength(1);
    expect(answered[0]?.addressedTo).toBe("candidate");
    expect(await inAppNotifications("material_request_received")).toHaveLength(0);
  });

  it("a pair whose only delegating material is WITHDRAWN toward this org is beyond the default (AC9)", async () => {
    await grantFullVisibility();
    await setPolicy("on_match");
    await withdrawMaterialShare(t.db, {
      personId: candidate.id,
      actorPersonId: candidate.id,
      materialId,
      granteeOrganizationId: organizationId,
    });
    await apply();
    const result = await fileMaterialRequest(
      t.db,
      context(),
      { jobId, personId: candidate.id, kind: "resume" },
      staff.id,
    );
    expect(result.autoAnswered).toBe(false);
    expect(result.request.status).toBe("open");
  });

  it("a policy loosened AFTER the reach leaves the ask a real decision — open row, then the person's grant opens", async () => {
    await grantFullVisibility();
    await apply(); // reach = match while the material is still private
    await setPolicy("on_match"); // loosening records nothing (non-retroactive)
    const result = await fileMaterialRequest(
      t.db,
      context(),
      { jobId, personId: candidate.id, kind: "resume" },
      staff.id,
    );
    expect(result.autoAnswered).toBe(false);
    expect(result.request.status).toBe("open");
    expect(await inAppNotifications("material_request_received")).toHaveLength(1);
    await fulfillMaterialRequestByGrant(t.db, {
      requestId: result.request.id,
      actorPersonId: candidate.id,
      sourceId: materialId,
    });
    expect((await consentEvents()).filter((row) => row.kind === "company_granted")).toMatchObject([
      { materialId, grantTrigger: "request" },
    ]);
    expect(
      (
        await listDisclosedMaterialsForOrganization(t.db, context(), {
          personId: candidate.id,
          level: "full",
        })
      ).map((row) => row.id),
    ).toEqual([materialId]);
  });

  it("a second open ask of the same pair × kind refuses already_open; a resolved round admits a new one (AC2)", async () => {
    await apply();
    const firstRound = await fileMaterialRequest(
      t.db,
      context(),
      { jobId, personId: candidate.id, kind: "resume" },
      staff.id,
    );
    await expectRefusal(
      fileMaterialRequest(
        t.db,
        context(),
        { jobId, personId: candidate.id, kind: "resume" },
        staff.id,
      ),
      "already_open",
    );
    // A DIFFERENT detail under kind "other" is a different ask — passes.
    await fileMaterialRequest(
      t.db,
      context(),
      { jobId, personId: candidate.id, kind: "other", detail: "Reference letter" },
      staff.id,
    );
    // Resolve the first round; a new round of the same kind then passes.
    await declineMaterialRequest(t.db, {
      requestId: firstRound.request.id,
      actorPersonId: candidate.id,
    });
    const newRound = await fileMaterialRequest(
      t.db,
      context(),
      { jobId, personId: candidate.id, kind: "resume" },
      staff.id,
    );
    expect(newRound.request.status).toBe("open");
    expect(await requestRows()).toHaveLength(3);
  });

  it("refuses job_not_found (cross-org and garbage alike), person_not_found, and no_relationship with zero writes (AC3)", async () => {
    const foreignJob = first(
      await t.db
        .insert(jobs)
        .values({
          organizationId: otherOrganizationId,
          title: "Elsewhere",
          posting: {
            schemaVersion: JOB_POSTING_VERSION,
            title: "Elsewhere",
            description: "Other org.",
            hiringOrganization: { name: "other" },
            // biome-ignore lint/suspicious/noExplicitAny: partial posting fixture
          } as any,
          publishedAt: new Date(),
        })
        .returning(),
    ).id;
    for (const [input, reason] of [
      [{ jobId: "not-a-uuid", personId: candidate.id, kind: "resume" }, "job_not_found"],
      [{ jobId: foreignJob, personId: candidate.id, kind: "resume" }, "job_not_found"],
      [{ jobId, personId: crypto.randomUUID(), kind: "resume" }, "person_not_found"],
      [{ jobId, personId: candidate.id, kind: "resume" }, "no_relationship"],
    ] as const) {
      await expectRefusal(
        fileMaterialRequest(
          t.db,
          context(),
          input as Parameters<typeof fileMaterialRequest>[2],
          staff.id,
        ),
        reason,
        reason,
      );
    }
    expect(await requestRows()).toHaveLength(0);
    expect(await inAppNotifications("material_request_received")).toHaveLength(0);
  });

  it("a requester with no roster row in this organization refuses person_not_found with zero writes, before the job is read (ADR-0185)", async () => {
    await apply();
    const rowDeleted = await seedPerson("Ichiro Deleted");
    await t.db
      .insert(orgMemberships)
      .values({ organizationId, personId: rowDeleted.id, role: "member" });
    await t.db.delete(orgMemberships).where(eq(orgMemberships.personId, rowDeleted.id));
    const removed = await seedPerson("Jiro Removed");
    await t.db
      .insert(orgMemberships)
      .values({ organizationId, personId: removed.id, role: "member" });
    await removeOrgMember(t.db, context(), { personId: removed.id });
    const elsewhere = await seedPerson("Saburo Neighbor");
    await t.db
      .insert(orgMemberships)
      .values({ organizationId: otherOrganizationId, personId: elsewhere.id, role: "admin" });
    const notificationsBefore = (await t.db.select().from(notificationDeliveries)).length;
    for (const [label, requesterId] of [
      ["roster row deleted by SQL", rowDeleted.id],
      ["removed by removeOrgMember", removed.id],
      ["member of another organization only", elsewhere.id],
      ["an id no person row holds", crypto.randomUUID()],
    ] as const) {
      await expectRefusal(
        fileMaterialRequest(
          t.db,
          context(),
          { jobId, personId: candidate.id, kind: "resume" },
          requesterId,
        ),
        "person_not_found",
        label,
      );
    }
    // The roster is read before the job: a non-member cannot tell a missing
    // job from a real one by the refusal.
    await expectRefusal(
      fileMaterialRequest(
        t.db,
        context(),
        { jobId: crypto.randomUUID(), personId: candidate.id, kind: "resume" },
        rowDeleted.id,
      ),
      "person_not_found",
      "missing job + non-member requester",
    );
    expect(await requestRows()).toHaveLength(0);
    expect(await t.db.select().from(notificationDeliveries)).toHaveLength(notificationsBefore);
  });

  it("an evaluator on the roster files like any member — the role is not asked", async () => {
    await apply();
    const evaluator = await seedPerson("Shiro Review");
    await t.db
      .insert(orgMemberships)
      .values({ organizationId, personId: evaluator.id, role: "evaluator" });
    const result = await fileMaterialRequest(
      t.db,
      context(),
      { jobId, personId: candidate.id, kind: "resume" },
      evaluator.id,
    );
    expect(result.request).toMatchObject({ status: "open", requestedByPersonId: evaluator.id });
    expect(await requestRows()).toHaveLength(1);
    expect(await inAppNotifications("material_request_received")).toHaveLength(1);
  });
});

describe("answer verbs — fulfil by grant and decline (AC3, AC4, AC5)", () => {
  async function fileOpenRequest(kind: "resume" | "portfolio" = "resume") {
    await apply();
    const result = await fileMaterialRequest(
      t.db,
      context(),
      { jobId, personId: candidate.id, kind },
      staff.id,
    );
    return result.request;
  }

  it("fulfillMaterialRequestByGrant lands ONE company_granted, stamps grant + material, and opens the employer read (AC4)", async () => {
    await grantFullVisibility();
    const request = await fileOpenRequest();
    const before = (await consentEvents()).length;
    const result = await fulfillMaterialRequestByGrant(t.db, {
      requestId: request.id,
      actorPersonId: candidate.id,
      sourceId: materialId,
    });
    const after = await consentEvents();
    expect(after.length).toBe(before + 1);
    expect(after.at(-1)).toMatchObject({
      kind: "company_granted",
      materialId,
      granteeOrganizationId: organizationId,
    });
    expect(result.request).toMatchObject({
      status: "fulfilled",
      resolution: "grant",
      resolvedMaterialId: materialId,
    });
    const disclosed = await listDisclosedMaterialsForOrganization(t.db, context(), {
      personId: candidate.id,
      level: "full",
    });
    expect(disclosed.map((material) => material.id)).toContain(materialId);
    const resolved = await inAppNotifications("material_request_resolved");
    expect(resolved).toHaveLength(1);
    expect(resolved[0]).toMatchObject({
      recipientToken: staff.subjectToken,
      addressedTo: "staff",
      subjectKind: "job",
      subjectRef: jobId,
    });
  });

  it("declineMaterialRequest flips the row ONLY — no consent event — and notifies the employer (AC3, AC5)", async () => {
    const request = await fileOpenRequest();
    const before = (await consentEvents()).length;
    const result = await declineMaterialRequest(t.db, {
      requestId: request.id,
      actorPersonId: candidate.id,
    });
    expect((await consentEvents()).length).toBe(before);
    expect(result.request).toMatchObject({ status: "declined", resolution: null });
    expect(result.request.resolvedAt).not.toBeNull();
    expect(await inAppNotifications("material_request_resolved")).toHaveLength(1);
  });

  it("refuses not_self, request_not_found, already_resolved, and material_not_found with zero writes (AC3)", async () => {
    await grantFullVisibility();
    const request = await fileOpenRequest();
    await expectRefusal(
      fulfillMaterialRequestByGrant(t.db, {
        requestId: request.id,
        actorPersonId: staff.id,
        sourceId: materialId,
      }),
      "not_self",
    );
    await expectRefusal(
      declineMaterialRequest(t.db, {
        requestId: crypto.randomUUID(),
        actorPersonId: candidate.id,
      }),
      "request_not_found",
    );
    await expectRefusal(
      fulfillMaterialRequestByGrant(t.db, {
        requestId: request.id,
        actorPersonId: candidate.id,
        sourceId: crypto.randomUUID(),
      }),
      "material_not_found",
    );
    // The failed grant left the request open and wrote no consent event.
    expect(first(await requestRows()).status).toBe("open");
    expect(await consentEvents()).toHaveLength(0);
    await declineMaterialRequest(t.db, {
      requestId: request.id,
      actorPersonId: candidate.id,
    });
    await expectRefusal(
      fulfillMaterialRequestByGrant(t.db, {
        requestId: request.id,
        actorPersonId: candidate.id,
        sourceId: materialId,
      }),
      "already_resolved",
    );
  });
});

describe("a row with nothing to hand over is outside sharing", () => {
  type ShelfRowValues = Pick<typeof profileImportSources.$inferInsert, "kind" | "ref" | "status"> &
    Partial<typeof profileImportSources.$inferInsert>;

  async function seedShelfRow(values: ShelfRowValues): Promise<string> {
    return first(
      await t.db
        .insert(profileImportSources)
        .values({ personId: candidate.id, label: "rirekisho-noext", ...values })
        .returning(),
    ).id;
  }

  const REFUSED_FILE = {
    kind: "file_document",
    ref: "inline:rirekisho-noext",
    status: "failed",
    error: "unsupported_format",
  } as const;
  const KEPT_FAILED_FILE = {
    kind: "file_document",
    ref: "imports/test/portfolio.txt",
    label: "portfolio.txt",
    status: "failed",
    error: "no_extractable_content",
  } as const;

  // Which materials cannot be delivered is the schema's isDeliverableMaterial
  // table; one of them stands here for the refusal of every verb that opens.
  const UNDELIVERABLE = [["a file refused for its format", REFUSED_FILE]] as const;
  const DELIVERABLE = [
    ["a failed import that kept its original", KEPT_FAILED_FILE],
    [
      "a file still waiting to be read",
      { kind: "file_document", ref: "imports/test/a.pdf", status: "queued" },
    ],
    ["a paste", { kind: "pasted_text", ref: "", content: "Experience text", status: "drafted" }],
  ] as const;

  /** A consent row as an earlier release wrote it — the gates no longer would. */
  async function plantConsent(
    targetId: string,
    values: Pick<typeof materialConsentRecords.$inferInsert, "kind"> &
      Partial<typeof materialConsentRecords.$inferInsert>,
  ): Promise<void> {
    await t.db.insert(materialConsentRecords).values({
      provenance: "provided",
      occurredAt: new Date(Date.now() - 60_000),
      personToken: candidate.subjectToken,
      materialId: targetId,
      ...values,
    });
  }
  const plantGrant = (targetId: string) =>
    plantConsent(targetId, { kind: "company_granted", granteeOrganizationId: organizationId });

  async function materialReceipts() {
    return (await t.db.select().from(disclosureEvents)).filter(
      (receipt) => receipt.materialId !== null,
    );
  }

  async function openRequestId(): Promise<string> {
    await grantFullVisibility();
    await apply();
    const filed = await fileMaterialRequest(
      t.db,
      context(),
      { jobId, personId: candidate.id, kind: "resume" },
      staff.id,
    );
    return filed.request.id;
  }

  /** The shelf's own verbs refuse with the consent choke's error, not the request choke's. */
  async function expectConsentRefusal(promise: Promise<unknown>, label?: string): Promise<void> {
    const error = await promise.then(
      () => null,
      (e: unknown) => e,
    );
    expect(error, label).toBeInstanceOf(MaterialConsentRefusedError);
    expect((error as MaterialConsentRefusedError).reason, label).toBe("material_not_found");
  }

  const shareOf = (targetId: string) => ({
    personId: candidate.id,
    actorPersonId: candidate.id,
    materialId: targetId,
    granteeOrganizationId: organizationId,
  });

  it.each(UNDELIVERABLE)(
    "%s: every verb that opens refuses and writes nothing",
    async (_what, values) => {
      const rowId = await seedShelfRow(values);
      const requestId = await openRequestId();
      const notified = (await inAppNotifications("material_request_resolved")).length;
      await expectRefusal(
        fulfillMaterialRequestByGrant(t.db, {
          requestId,
          actorPersonId: candidate.id,
          sourceId: rowId,
        }),
        "material_not_found",
      );
      await expectConsentRefusal(
        setMaterialDisclosurePolicy(t.db, {
          personId: candidate.id,
          actorPersonId: candidate.id,
          materialId: rowId,
          policy: "on_match",
        }),
      );
      await expectConsentRefusal(grantMaterialShare(t.db, shareOf(rowId)));
      expect(first(await requestRows())).toMatchObject({
        status: "open",
        resolution: null,
        resolvedMaterialId: null,
      });
      expect(await consentEvents()).toHaveLength(0);
      expect(await materialReceipts()).toHaveLength(0);
      expect(await inAppNotifications("material_request_resolved")).toHaveLength(notified);
      // The request is still answerable with a material that has an original.
      const answered = await fulfillMaterialRequestByGrant(t.db, {
        requestId,
        actorPersonId: candidate.id,
        sourceId: materialId,
      });
      expect(answered.request).toMatchObject({
        status: "fulfilled",
        resolvedMaterialId: materialId,
      });
    },
  );

  it.each(DELIVERABLE)("%s: policy, grant and answer all go through", async (_what, values) => {
    const keptId = await seedShelfRow(values);
    const requestId = await openRequestId();
    await setPolicy("on_scheduling", keptId);
    const answered = await fulfillMaterialRequestByGrant(t.db, {
      requestId,
      actorPersonId: candidate.id,
      sourceId: keptId,
    });
    expect(answered.request).toMatchObject({
      status: "fulfilled",
      resolution: "grant",
      resolvedMaterialId: keptId,
    });
    await grantMaterialShare(t.db, shareOf(keptId));
    expect((await consentEvents()).map((event) => [event.kind, event.materialId])).toEqual([
      ["policy_set", keptId],
      ["company_granted", keptId],
      ["company_granted", keptId],
    ]);
  });

  it("a re-run changes nothing: queued again, the row still refuses", async () => {
    const rowId = await seedShelfRow(REFUSED_FILE);
    const requestId = await openRequestId();
    const retried = await retryImportSource(t.db, { personId: candidate.id, sourceId: rowId });
    expect(retried).toMatchObject({ id: rowId, status: "queued", error: null });
    await expectRefusal(
      fulfillMaterialRequestByGrant(t.db, {
        requestId,
        actorPersonId: candidate.id,
        sourceId: rowId,
      }),
      "material_not_found",
    );
    await expectConsentRefusal(grantMaterialShare(t.db, shareOf(rowId)));
    expect(await consentEvents()).toHaveLength(0);
  });

  it("no writer after registration moves the judgement, on either kind of row", async () => {
    const draft = { fragment: {}, resolved: {} };
    const requeueThumbnail = (id: string) =>
      t.db
        .update(profileImportSources)
        .set({ thumbnailStatus: "queued" })
        .where(eq(profileImportSources.id, id))
        .returning();
    // Ordered so that every verb finds the row in a state it acts on.
    const verbs: [string, (id: string) => Promise<unknown>][] = [
      ["processing", (id) => markImportSourceProcessing(t.db, id)],
      ["stage", (id) => markImportSourceStage(t.db, id, "extracting")],
      ["failed", (id) => markImportSourceFailed(t.db, id, "extraction_failed")],
      ["retry", (id) => retryImportSource(t.db, { personId: candidate.id, sourceId: id })],
      ["drafted", (id) => markImportSourceDrafted(t.db, id, draft)],
      [
        "resolve",
        (id) =>
          resolveImportDraftEntries(t.db, { personId: candidate.id, sourceId: id, entries: {} }),
      ],
      ["thumbnail queued", (id) => requeueThumbnail(id).then(first)],
      ["thumbnail processing", (id) => markImportSourceThumbnailProcessing(t.db, id)],
      ["thumbnail ready", (id) => markImportSourceThumbnailReady(t.db, id, "imports/test/t.png")],
      ["thumbnail requeued", (id) => requeueThumbnail(id).then(first)],
      ["thumbnail failed", (id) => markImportSourceThumbnailFailed(t.db, id)],
    ];
    const withoutId = await seedShelfRow({ ...REFUSED_FILE, status: "queued", error: null });
    const withId = await seedShelfRow({
      kind: "file_document",
      ref: "imports/test/b.pdf",
      label: "b.pdf",
      status: "queued",
    });
    for (const [name, verb] of verbs) {
      // Non-null: the verb took the row, so the assertion below is about a
      // row it has just written.
      expect(await verb(withoutId), `${name} without`).not.toBeNull();
      expect(await verb(withId), `${name} with`).not.toBeNull();
      // The room list holds deliverable rows only (no share is on record).
      const listed = await listMaterialShareStatesForPair(t.db, context(), candidate.id);
      expect(
        listed.map((state) => state.id),
        name,
      ).toEqual([materialId, withId]);
      await expectConsentRefusal(grantMaterialShare(t.db, shareOf(withoutId)), name);
    }
    expect(await consentEvents()).toHaveLength(0);
    await grantMaterialShare(t.db, shareOf(withId));
    expect(await consentEvents()).toHaveLength(1);
  });

  it("withdrawal and the sharing-end clock still close a share already on record", async () => {
    const rowId = await seedShelfRow(REFUSED_FILE);
    const otherId = await seedShelfRow({ ...REFUSED_FILE, label: "sakuhin.heic" });
    await plantGrant(rowId);
    await plantGrant(otherId);
    await withdrawMaterialShare(t.db, shareOf(rowId));
    const closed = await withTransaction(t.db, (tx) =>
      recordSharingEndMaterialClosures(tx, {
        personToken: candidate.subjectToken,
        granteeOrganizationId: organizationId,
        occurredAt: new Date(),
      }),
    );
    expect(closed).toEqual({ closed: 1 });
    expect(
      (await consentEvents())
        .filter((event) => event.kind === "company_withdrawn")
        .map((event) => [event.materialId, event.endTrigger])
        .sort(),
    ).toEqual(
      [
        [rowId, null],
        [otherId, "engagement_ended"],
      ].sort(),
    );
  });

  it("a milestone opens the deliverable row and passes over the other, policy or standing grant", async () => {
    const policyRowId = await seedShelfRow(REFUSED_FILE);
    const grantedRowId = await seedShelfRow({ ...REFUSED_FILE, label: "sakuhin.heic" });
    await plantConsent(policyRowId, { kind: "policy_set", policy: "on_match" });
    // A grant recorded below `full`: its receipt was deferred to this reach.
    await plantGrant(grantedRowId);
    await grantFullVisibility();
    await apply();
    expect(await materialReceipts()).toHaveLength(0);
    expect((await consentEvents()).map((event) => event.kind).sort()).toEqual([
      "company_granted",
      "policy_set",
    ]);
    expect(await inAppNotifications("material_disclosure_opened")).toHaveLength(0);
  });

  it("the same reach still opens a row that kept its original, deferred receipt included", async () => {
    const keptId = await seedShelfRow(KEPT_FAILED_FILE);
    await seedShelfRow(REFUSED_FILE).then((id) =>
      plantConsent(id, { kind: "policy_set", policy: "on_match" }),
    );
    await setPolicy("on_match", keptId);
    await plantGrant(materialId);
    await grantFullVisibility();
    await apply();
    expect(
      (await materialReceipts())
        .map((receipt) => [receipt.materialId, receipt.materialAction])
        .sort(),
    ).toEqual(
      [
        [keptId, "opened"],
        [materialId, "opened"],
      ].sort(),
    );
    const opened = await inAppNotifications("material_disclosure_opened");
    expect(opened).toHaveLength(1);
    expect(opened[0]?.addressedTo).toBe("candidate");
  });

  it("the employer's reads never hold a granted row with nothing behind it", async () => {
    const rowId = await seedShelfRow(REFUSED_FILE);
    await plantGrant(rowId);
    await grantFullVisibility();
    await apply();
    const open = await withTransaction(t.db, (tx) =>
      discloseableMaterialIds(tx, context(), candidate.id),
    );
    expect(open).toEqual(new Set());
    expect(
      await listDisclosedMaterialsForOrganization(t.db, context(), {
        personId: candidate.id,
        level: "full",
      }),
    ).toEqual([]);
    expect(
      await recordMaterialAccess(t.db, context(), {
        personId: candidate.id,
        materialId: rowId,
        level: "full",
        action: "viewed",
      }),
    ).toBe(false);
    expect(await materialReceipts()).toHaveLength(0);
    // Control: the same grant on a row with an original lists and records.
    await grantMaterialShare(t.db, shareOf(materialId));
    expect(
      (
        await listDisclosedMaterialsForOrganization(t.db, context(), {
          personId: candidate.id,
          level: "full",
        })
      ).map((row) => row.id),
    ).toEqual([materialId]);
    expect(
      await recordMaterialAccess(t.db, context(), {
        personId: candidate.id,
        materialId,
        level: "full",
        action: "viewed",
      }),
    ).toBe(true);
  });

  it("a request reaches the person when only an undeliverable row is shared; a real one answers it", async () => {
    const rowId = await seedShelfRow(REFUSED_FILE);
    await plantGrant(rowId);
    await grantFullVisibility();
    await apply();
    const received = (await inAppNotifications("material_request_received")).length;
    const asked = await fileMaterialRequest(
      t.db,
      context(),
      { jobId, personId: candidate.id, kind: "resume" },
      staff.id,
    );
    expect(asked.autoAnswered).toBe(false);
    expect(asked.request).toMatchObject({ status: "open", resolution: null });
    expect(await inAppNotifications("material_request_received")).toHaveLength(received + 1);
    const pipeline = async () =>
      (
        await summarizePairMaterialStatusForJob(t.db, context(), {
          jobId,
          personIds: [candidate.id],
        })
      ).get(candidate.id);
    expect(await pipeline()).toMatchObject({ open: true, disclosed: false });

    await grantMaterialShare(t.db, shareOf(materialId));
    const again = await fileMaterialRequest(
      t.db,
      context(),
      { jobId, personId: candidate.id, kind: "portfolio" },
      staff.id,
    );
    expect(again.autoAnswered).toBe(true);
    expect(again.request).toMatchObject({ status: "fulfilled", resolution: "delegation" });
    expect(await pipeline()).toMatchObject({ disclosed: true });
  });

  it("a declared submission asks the person unless a deliverable material is open", async () => {
    const declaringJobId = await seedJob([
      { kind: "resume", stage: "match", necessity: "required" },
    ]);
    const rowId = await seedShelfRow(REFUSED_FILE);
    await plantGrant(rowId);
    await plantConsent(rowId, { kind: "policy_set", policy: "on_match" });
    await grantFullVisibility();
    await apply(declaringJobId);
    expect((await requestRows()).map((row) => [row.origin, row.status])).toEqual([
      ["declaration", "open"],
    ]);
    // The forecast reads the same boundary: an undeliverable row's policy
    // delegates nothing.
    expect(await getDisclosureBoundary(t.db, context(), candidate.id)).toBeNull();
    expect(await getDisclosureBoundaryForPerson(t.db, candidate.id)).toBeNull();

    // Control on a second job: with a deliverable material open, windless.
    await setPolicy("on_match");
    const secondJobId = await seedJob([{ kind: "resume", stage: "match", necessity: "required" }]);
    await grantMaterialShare(t.db, shareOf(materialId));
    await apply(secondJobId);
    expect((await requestRows()).filter((row) => row.jobId === secondJobId)).toHaveLength(0);
    expect(await getDisclosureBoundary(t.db, context(), candidate.id)).toBe("match");
    expect(await getDisclosureBoundaryForPerson(t.db, candidate.id)).toBe("match");
  });

  it("the person's own reads: private on the shelf with its shares kept, absent from the summary", async () => {
    const rowId = await seedShelfRow(REFUSED_FILE);
    const bareId = await seedShelfRow({ ...REFUSED_FILE, label: "sakuhin.heic" });
    await plantConsent(rowId, { kind: "policy_set", policy: "on_match" });
    await plantGrant(rowId);
    await plantConsent(bareId, { kind: "policy_set", policy: "on_scheduling" });
    await setPolicy("on_interview_passed");
    await grantFullVisibility();
    const overview = await getMaterialDisclosureOverviewForPerson(t.db, candidate.id);
    expect(overview?.get(rowId)).toEqual({
      policy: "private",
      shares: [{ organizationId, organizationName: "Hiring Ltd.", state: "granted" }],
    });
    expect(overview?.get(bareId)).toEqual({ policy: "private", shares: [] });
    expect(overview?.get(materialId)).toMatchObject({ policy: "on_interview_passed" });
    const summary = await getMaterialPrivacySummaryForPerson(t.db, candidate.id);
    expect(summary?.map((entry) => entry.materialId)).toEqual([materialId]);
  });

  it("the room lists deliverable rows, and an undeliverable one only with its share record", async () => {
    const sharedId = await seedShelfRow(REFUSED_FILE);
    const withdrawnId = await seedShelfRow({ ...REFUSED_FILE, label: "sakuhin.heic" });
    const bareId = await seedShelfRow({ ...REFUSED_FILE, label: "nothing" });
    const keptId = await seedShelfRow(KEPT_FAILED_FILE);
    await plantConsent(bareId, { kind: "policy_set", policy: "on_match" });
    await plantGrant(sharedId);
    await plantGrant(withdrawnId);
    await withdrawMaterialShare(t.db, shareOf(withdrawnId));
    await grantFullVisibility();
    await apply();
    const states = await listMaterialShareStatesForPair(t.db, context(), candidate.id);
    expect(states.map((state) => [state.id, state.state, state.canShare])).toEqual([
      [materialId, "none", true],
      [sharedId, "granted", false],
      [withdrawnId, "withdrawn", false],
      [keptId, "none", true],
    ]);
    // A share toward ANOTHER company is not this room's record.
    const elsewhere = await listMaterialShareStatesForPair(
      t.db,
      { organizationId: otherOrganizationId },
      candidate.id,
    );
    expect(elsewhere.map((state) => state.id)).toEqual([materialId, keptId]);
  });
});

describe("the room's share state says only the record", () => {
  it("a policy widened after the pair reached its stage stays none — nothing opened", async () => {
    await grantFullVisibility();
    await apply();
    await setPolicy("on_match");
    const states = await listMaterialShareStatesForPair(t.db, context(), candidate.id);
    expect(states.map((state) => [state.id, state.state, state.canShare])).toEqual([
      [materialId, "none", true],
    ]);
    // The reader and the gate agree: no share is on record.
    expect(await consentEvents()).toMatchObject([{ kind: "policy_set" }]);
  });
});

describe("the declaration engine on the auto-open seam (AC5–AC8)", () => {
  it("beyond the default: a scheduling declaration vs on_interview_passed opens a request; re-reach is idempotent (AC6)", async () => {
    jobId = await seedJob([{ kind: "portfolio", stage: "scheduling", necessity: "optional" }]);
    await grantFullVisibility();
    await setPolicy("on_interview_passed");
    const { candidacy } = await apply();
    expect(await requestRows()).toHaveLength(0); // match reach — the scheduling declaration waits
    await transitionCandidacy(t.db, staffRecordViewer(context()), {
      candidacyId: candidacy.id,
      to: "interviewing",
    });
    await proposeInterviewSlot(t.db, context(), {
      candidacyId: candidacy.id,
      startsAt: daysFromNow(3),
    });
    const rows = await requestRows();
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({
      origin: "declaration",
      kind: "portfolio",
      stage: "scheduling",
      status: "open",
      note: null,
      requestedByPersonId: null,
    });
    expect(await inAppNotifications("material_request_received")).toHaveLength(1);
    // The same writer class re-fires — the declaration unique absorbs it.
    await proposeInterviewSlot(t.db, context(), {
      candidacyId: candidacy.id,
      startsAt: daysFromNow(4),
    });
    expect(await requestRows()).toHaveLength(1);
    expect(await inAppNotifications("material_request_received")).toHaveLength(1);
  });

  it("within the default: an interview_passed declaration vs on_match stays windless — auto-open only (AC7)", async () => {
    jobId = await seedJob([{ kind: "resume", stage: "interview_passed", necessity: "required" }]);
    await grantFullVisibility();
    await setPolicy("on_match");
    const { candidacy } = await apply();
    await transitionCandidacy(t.db, staffRecordViewer(context()), {
      candidacyId: candidacy.id,
      to: "offered",
    });
    expect(await requestRows()).toHaveLength(0);
    expect(await inAppNotifications("material_request_received")).toHaveLength(0);
    expect(await inAppNotifications("material_disclosure_opened")).toHaveLength(1);
  });

  it("a candidate with no materials at all is beyond the default — the upload path is the card's answer (AC6)", async () => {
    jobId = await seedJob([{ kind: "work_history", stage: "match", necessity: "required" }]);
    await t.db.delete(profileImportSources);
    await apply();
    const rows = await requestRows();
    expect(rows).toHaveLength(1);
    expect(rows[0]?.status).toBe("open");
  });

  it("a detail-narrowed NON-other declaration generates without aborting the milestone writer", async () => {
    jobId = await seedJob([
      { kind: "resume", detail: "English resume", stage: "match", necessity: "optional" },
    ]);
    await apply();
    const rows = await requestRows();
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({
      origin: "declaration",
      kind: "resume",
      detail: "English resume",
      status: "open",
    });
  });

  it("an adhoc NON-other ask may carry a narrowing detail too", async () => {
    await apply();
    const result = await fileMaterialRequest(
      t.db,
      context(),
      { jobId, personId: candidate.id, kind: "resume", detail: "English resume" },
      staff.id,
    );
    expect(result.request).toMatchObject({
      kind: "resume",
      detail: "English resume",
      status: "open",
    });
  });

  it("a declined declaration never regenerates at a later milestone (AC5, ADR-0109)", async () => {
    jobId = await seedJob([{ kind: "portfolio", stage: "match", necessity: "optional" }]);
    const { candidacy } = await apply();
    const [row] = await requestRows();
    expect(row).toBeDefined();
    if (row === undefined) throw new Error("declaration row missing");
    await declineMaterialRequest(t.db, {
      requestId: row.id,
      actorPersonId: candidate.id,
    });
    // Later milestones re-evaluate every covered stage — the declined round
    // must block regeneration through the declaration unique.
    await transitionCandidacy(t.db, staffRecordViewer(context()), {
      candidacyId: candidacy.id,
      to: "offered",
    });
    const rows = await requestRows();
    expect(rows).toHaveLength(1);
    expect(rows[0]?.status).toBe("declined");
  });

  it("listMaterialRequestsForPair reads the pair's history latest-first on both faces", async () => {
    jobId = await seedJob([{ kind: "portfolio", stage: "match", necessity: "optional" }]);
    await apply();
    await fileMaterialRequest(
      t.db,
      context(),
      { jobId, personId: candidate.id, kind: "resume", note: "This too" },
      staff.id,
    );
    const entries = await listMaterialRequestsForPair(t.db, context(), {
      jobId,
      personId: candidate.id,
    });
    expect(entries).toHaveLength(2);
    expect(entries.map((entry) => entry.origin)).toEqual(["adhoc", "declaration"]);
    expect(
      await listMaterialRequestsForPair(t.db, context(), {
        jobId: crypto.randomUUID(),
        personId: candidate.id,
      }),
    ).toEqual([]);
  });
});

describe("the resolved material on both request projections", () => {
  /** A grant-fulfilled, an identity-fulfilled, a delegation-born and an open row on one pair. */
  async function seedFourStates(): Promise<{
    granted: string;
    identity: string;
    delegated: string;
    open: string;
  }> {
    await grantFullVisibility();
    await apply();
    const granted = await fileMaterialRequest(
      t.db,
      context(),
      { jobId, personId: candidate.id, kind: "resume" },
      staff.id,
    );
    await fulfillMaterialRequestByGrant(t.db, {
      requestId: granted.request.id,
      actorPersonId: candidate.id,
      sourceId: materialId,
    });
    // A subject-kind row: the `full` consent already opens the name, so the
    // ask is born fulfilled — and the CHECK keeps its material id NULL.
    const identity = await fileMaterialRequest(
      t.db,
      context(),
      { jobId, personId: candidate.id, kind: "identity" },
      staff.id,
    );
    expect(identity.autoAnswered).toBe(true);
    // The grant above recorded the material open toward the employer, so a
    // second ask for it is born fulfilled by delegation (no material id).
    const delegated = await fileMaterialRequest(
      t.db,
      context(),
      { jobId, personId: candidate.id, kind: "resume" },
      staff.id,
    );
    expect(delegated.autoAnswered).toBe(true);
    const open = await fileMaterialRequest(
      t.db,
      context(),
      { jobId, personId: candidate.id, kind: "portfolio" },
      staff.id,
    );
    return {
      granted: granted.request.id,
      identity: identity.request.id,
      delegated: delegated.request.id,
      open: open.request.id,
    };
  }

  it("carries the shared material's id and current label on the grant row only, on both projections (AC1, AC3, AC4)", async () => {
    const ids = await seedFourStates();
    const byId = (
      entries: Array<{
        id: string;
        resolvedMaterialId: string | null;
        resolvedMaterialLabel: string | null;
      }>,
    ) => new Map(entries.map((entry) => [entry.id, entry]));
    const pair = byId(
      await listMaterialRequestsForPair(t.db, context(), { jobId, personId: candidate.id }),
    );
    const page = byId(
      (await listMaterialRequestsPage(t.db, { personId: candidate.id }, { limit: 10 })).entries,
    );
    for (const projection of [pair, page]) {
      expect(projection.size).toBe(4);
      expect(projection.get(ids.granted)).toMatchObject({
        resolution: "grant",
        resolvedMaterialId: materialId,
        resolvedMaterialLabel: "Resume.pdf",
      });
      for (const id of [ids.identity, ids.delegated, ids.open]) {
        expect(projection.get(id)).toMatchObject({
          resolvedMaterialId: null,
          resolvedMaterialLabel: null,
        });
      }
    }
    // The keyset walk is unchanged by the leftJoin: 2 + 2 over the same order.
    const page1 = await listMaterialRequestsPage(t.db, { personId: candidate.id }, { limit: 2 });
    expect(page1.entries).toHaveLength(2);
    expect(page1.nextCursor).not.toBeNull();
    const page2 = await listMaterialRequestsPage(
      t.db,
      { personId: candidate.id },
      {
        limit: 2,
        ...(page1.nextCursor !== null && { cursor: page1.nextCursor }),
      },
    );
    expect(page2.entries).toHaveLength(2);
    expect(page2.nextCursor).toBeNull();
    expect([...page1.entries, ...page2.entries].map((entry) => entry.id)).toEqual([
      ids.open,
      ids.delegated,
      ids.identity,
      ids.granted,
    ]);
  });

  it("keeps the id and drops the label to null once the material is deleted — the designed dangling state (AC2)", async () => {
    const ids = await seedFourStates();
    expect(
      await deleteImportSource(t.db, { personId: candidate.id, sourceId: materialId }),
    ).not.toBeNull();
    const pairRow = (
      await listMaterialRequestsForPair(t.db, context(), { jobId, personId: candidate.id })
    ).find((entry) => entry.id === ids.granted);
    const pageRow = (
      await listMaterialRequestsPage(t.db, { personId: candidate.id }, { limit: 10 })
    ).entries.find((entry) => entry.id === ids.granted);
    for (const row of [pairRow, pageRow]) {
      expect(row).toMatchObject({
        resolution: "grant",
        resolvedMaterialId: materialId,
        resolvedMaterialLabel: null,
      });
    }
  });
});

describe("listMaterialRequestsPage — the person-axis keyset page", () => {
  async function seedThreeAsks(): Promise<void> {
    await apply();
    for (const kind of ["resume", "portfolio", "work_history"] as const) {
      await fileMaterialRequest(t.db, context(), { jobId, personId: candidate.id, kind }, staff.id);
    }
  }

  it("walks all pages over the µs-precision boundary, newest first, with display facets", async () => {
    await seedThreeAsks();
    const viewer = { personId: candidate.id };
    const page1 = await listMaterialRequestsPage(t.db, viewer, { limit: 2 });
    expect(page1.entries.map((entry) => entry.kind)).toEqual(["work_history", "portfolio"]);
    expect(page1.entries[0]).toMatchObject({
      jobId,
      organizationName: "Hiring Ltd.",
      jobTitle: "Founding Engineer",
      declineNote: null,
    });
    expect(page1.nextCursor).not.toBeNull();
    const page2 = await listMaterialRequestsPage(t.db, viewer, {
      limit: 2,
      ...(page1.nextCursor !== null && { cursor: page1.nextCursor }),
    });
    expect(page2.entries.map((entry) => entry.kind)).toEqual(["resume"]);
    expect(page2.nextCursor).toBeNull();
    // The status filter composes with the same order.
    const open = await listMaterialRequestsPage(t.db, viewer, {
      limit: 10,
      status: "open",
    });
    expect(open.entries).toHaveLength(3);
    // Another person's axis is empty — and a garbage id is indistinguishable.
    expect(
      (await listMaterialRequestsPage(t.db, { personId: staff.id }, { limit: 10 })).entries,
    ).toEqual([]);
    expect(
      (await listMaterialRequestsPage(t.db, { personId: "garbage" }, { limit: 10 })).entries,
    ).toEqual([]);
  });
});

describe("declineMaterialRequest note", () => {
  it("persists a trimmed note on the declined row and rejects an over-ceiling note before any write", async () => {
    await apply();
    const filed = await fileMaterialRequest(
      t.db,
      context(),
      { jobId, personId: candidate.id, kind: "resume" },
      staff.id,
    );
    await expect(
      declineMaterialRequest(t.db, {
        requestId: filed.request.id,
        actorPersonId: candidate.id,
        note: "a".repeat(2001),
      }),
    ).rejects.toMatchObject({ name: "ZodError" });
    const stillOpen = await requestRows();
    expect(stillOpen[0]?.status).toBe("open");
    const declined = await declineMaterialRequest(t.db, {
      requestId: filed.request.id,
      actorPersonId: candidate.id,
      note: "  We will pass this time  ",
    });
    expect(declined.request.status).toBe("declined");
    expect(declined.request.declineNote).toBe("We will pass this time");
  });
});

describe("summarizePairMaterialStatusForJob — the pipeline glance", () => {
  it("folds the request now-state per person in ONE batch: open / declined / all-false alike", async () => {
    const second = await seedPerson("Jiro Second");
    await apply();
    await openCandidacyForTest(t.db, { personId: second.id, jobId });
    await fileMaterialRequest(
      t.db,
      context(),
      { jobId, personId: candidate.id, kind: "resume" },
      staff.id,
    );
    const declinedRound = await fileMaterialRequest(
      t.db,
      context(),
      { jobId, personId: second.id, kind: "portfolio" },
      staff.id,
    );
    await declineMaterialRequest(t.db, {
      requestId: declinedRound.request.id,
      actorPersonId: second.id,
    });
    const ghost = crypto.randomUUID();
    const summaries = await summarizePairMaterialStatusForJob(t.db, context(), {
      jobId,
      personIds: [candidate.id, second.id, ghost, "not-a-uuid"],
    });
    expect(summaries.get(candidate.id)).toEqual({
      open: true,
      declined: false,
      disclosed: false,
      scheduledStage: null,
    });
    expect(summaries.get(second.id)).toEqual({
      open: false,
      declined: true,
      disclosed: false,
      scheduledStage: null,
    });
    // An unknown person reads all-false — indistinguishable from a quiet pair.
    expect(summaries.get(ghost)).toEqual({
      open: false,
      declined: false,
      disclosed: false,
      scheduledStage: null,
    });
    expect(summaries.has("not-a-uuid")).toBe(false);
  });

  it("fulfilled grants show disclosed under the room list access rule (AC7)", async () => {
    await grantFullVisibility();
    await apply();
    const request = await fileMaterialRequest(
      t.db,
      context(),
      { jobId, personId: candidate.id, kind: "resume" },
      staff.id,
    );
    await fulfillMaterialRequestByGrant(t.db, {
      requestId: request.request.id,
      actorPersonId: candidate.id,
      sourceId: materialId,
    });
    const disclosed = await listDisclosedMaterialsForOrganization(t.db, context(), {
      personId: candidate.id,
      level: "full",
    });
    expect(disclosed.map((material) => material.id)).toContain(materialId);
    const summary = (
      await summarizePairMaterialStatusForJob(t.db, context(), {
        jobId,
        personIds: [candidate.id],
      })
    ).get(candidate.id);
    // The fulfilled round closes and the chip reflects active sharing.
    expect(summary).toEqual({
      open: false,
      declined: false,
      disclosed: true,
      scheduledStage: null,
    });
  });

  it("scheduled: reach<stage AND boundary≤stage only — earliest declared stage wins, and reach consumes it", async () => {
    jobId = await seedJob([
      { kind: "portfolio", stage: "interview_passed", necessity: "optional" },
      { kind: "resume", stage: "scheduling", necessity: "optional" },
    ]);
    await grantFullVisibility();
    await setPolicy("on_scheduling");
    const { candidacy } = await apply(); // reach = match
    const before = (
      await summarizePairMaterialStatusForJob(t.db, context(), {
        jobId,
        personIds: [candidate.id],
      })
    ).get(candidate.id);
    // Both declarations qualify (boundary=scheduling covers both); the
    // earliest stage is the forecast. Nothing is open or disclosed yet.
    expect(before).toEqual({
      open: false,
      declined: false,
      disclosed: false,
      scheduledStage: "scheduling",
    });
    await transitionCandidacy(t.db, staffRecordViewer(context()), {
      candidacyId: candidacy.id,
      to: "interviewing",
    });
    await proposeInterviewSlot(t.db, context(), {
      candidacyId: candidacy.id,
      startsAt: daysFromNow(3),
    });
    const after = (
      await summarizePairMaterialStatusForJob(t.db, context(), {
        jobId,
        personIds: [candidate.id],
      })
    ).get(candidate.id);
    // Scheduling reach: the covered declaration auto-opened windlessly (no
    // row), disclosure is live, and the forecast moves to the next stage.
    expect(after).toEqual({
      open: false,
      declined: false,
      disclosed: true,
      scheduledStage: "interview_passed",
    });
  });

  it("never forecasts on a null boundary: private-only and withdrawn-only pairs stay unscheduled", async () => {
    jobId = await seedJob([{ kind: "resume", stage: "scheduling", necessity: "optional" }]);
    await grantFullVisibility();
    await apply();
    const whilePrivate = (
      await summarizePairMaterialStatusForJob(t.db, context(), {
        jobId,
        personIds: [candidate.id],
      })
    ).get(candidate.id);
    expect(whilePrivate?.scheduledStage).toBeNull();
    await setPolicy("on_match");
    await withdrawMaterialShare(t.db, {
      personId: candidate.id,
      actorPersonId: candidate.id,
      materialId,
      granteeOrganizationId: organizationId,
    });
    const afterWithdrawal = (
      await summarizePairMaterialStatusForJob(t.db, context(), {
        jobId,
        personIds: [candidate.id],
      })
    ).get(candidate.id);
    expect(afterWithdrawal).toEqual({
      open: false,
      declined: false,
      disclosed: false,
      scheduledStage: null,
    });
  });

  it("never forecasts beyond the boundary or on declaration-less postings", async () => {
    await grantFullVisibility();
    await setPolicy("on_interview_passed");
    const beyondJob = await seedJob([
      { kind: "resume", stage: "scheduling", necessity: "optional" },
    ]);
    await apply(beyondJob);
    const beyond = (
      await summarizePairMaterialStatusForJob(t.db, context(), {
        jobId: beyondJob,
        personIds: [candidate.id],
      })
    ).get(candidate.id);
    // boundary=interview_passed does not cover a scheduling declaration.
    expect(beyond?.scheduledStage).toBeNull();
    await setPolicy("on_match");
    const bareJob = await seedJob([]);
    await apply(bareJob);
    const bare = (
      await summarizePairMaterialStatusForJob(t.db, context(), {
        jobId: bareJob,
        personIds: [candidate.id],
      })
    ).get(candidate.id);
    expect(bare?.scheduledStage).toBeNull();
  });
});

describe("listMaterialRequestHistoryForPerson — the /privacy request series", () => {
  it("returns every round newest-first with org/job facets — a grant round is ONE entry", async () => {
    await grantFullVisibility();
    await apply();
    const firstRound = await fileMaterialRequest(
      t.db,
      context(),
      { jobId, personId: candidate.id, kind: "resume" },
      staff.id,
    );
    await declineMaterialRequest(t.db, {
      requestId: firstRound.request.id,
      actorPersonId: candidate.id,
      note: "We will pass this time",
    });
    const secondRound = await fileMaterialRequest(
      t.db,
      context(),
      { jobId, personId: candidate.id, kind: "resume" },
      staff.id,
    );
    // Apply before granting access. An existing grant would suppress the request.
    const declarationJob = await seedJob([
      { kind: "other", detail: "Reference letter", stage: "match", necessity: "optional" },
    ]);
    await apply(declarationJob);
    await fulfillMaterialRequestByGrant(t.db, {
      requestId: secondRound.request.id,
      actorPersonId: candidate.id,
      sourceId: materialId,
    });
    // The grant above IS a recorded opening: the portfolio ask lands over an
    // organization the record already opens a material to — born fulfilled.
    await fileMaterialRequest(
      t.db,
      context(),
      { jobId, personId: candidate.id, kind: "portfolio" },
      staff.id,
    );
    const history = await listMaterialRequestHistoryForPerson(t.db, candidate.id);
    // One entry per ROW — a grant-fulfilled round contributes exactly one
    // (the ledger's answered fact is the consent stream's company_granted).
    expect(history).toHaveLength(4);
    expect(history?.map((entry) => [entry.kind, entry.status])).toEqual([
      ["portfolio", "fulfilled"],
      ["other", "open"],
      ["resume", "fulfilled"],
      ["resume", "declined"],
    ]);
    expect(history?.[0]).toMatchObject({ origin: "adhoc", resolution: "delegation", stage: null });
    expect(history?.[1]).toMatchObject({
      origin: "declaration",
      kind: "other",
      detail: "Reference letter",
      stage: "match",
      resolution: null,
      organizationName: "Hiring Ltd.",
      jobTitle: "Founding Engineer",
      resolvedAt: null,
    });
    expect(history?.[2]).toMatchObject({ resolution: "grant" });
    expect(history?.[3]).toMatchObject({ resolution: null, origin: "adhoc" });
    expect(history?.[3]?.resolvedAt).not.toBeNull();
    // The note and the decline's word are room context — structurally absent.
    expect(history?.[3]).not.toHaveProperty("declineNote");
    expect(history?.[3]).not.toHaveProperty("note");
  });

  it("null for garbage and missing persons alike; [] for a person with no requests", async () => {
    expect(await listMaterialRequestHistoryForPerson(t.db, "not-a-uuid")).toBeNull();
    expect(await listMaterialRequestHistoryForPerson(t.db, crypto.randomUUID())).toBeNull();
    expect(await listMaterialRequestHistoryForPerson(t.db, staff.id)).toEqual([]);
  });
});

describe("the identity share request — one grammar for the name", () => {
  type IdentityPolicy = "private" | "on_match" | "on_scheduling" | "on_interview_passed";

  async function setIdentityPolicy(policy: IdentityPolicy): Promise<void> {
    await setDisclosurePolicy(t.db, {
      personId: candidate.id,
      actorPersonId: candidate.id,
      subject: "identity",
      policy,
    });
  }

  async function withdrawName(): Promise<void> {
    await withdrawConsent(t.db, {
      personId: candidate.id,
      actorPersonId: candidate.id,
      granteeOrganizationId: organizationId,
    });
  }

  async function fileIdentity() {
    return await fileMaterialRequest(
      t.db,
      context(),
      { jobId, personId: candidate.id, kind: "identity" },
      staff.id,
    );
  }

  async function nameEvents() {
    return await t.db.select().from(consentRecords);
  }

  /** Direct inserts that bypass the choke — the CHECK is the last line. */
  async function expectCheckViolation(
    values: Partial<typeof materialRequests.$inferInsert>,
    label: string,
    pattern = /material_requests_subject_kind_check/,
  ): Promise<void> {
    const error = await t.db
      .insert(materialRequests)
      .values({
        organizationId,
        jobId,
        personId: candidate.id,
        origin: "adhoc",
        kind: "identity",
        ...values,
      })
      .then(
        () => undefined,
        (e: unknown) => e as Error & { cause?: Error },
      );
    expect(error, label).toBeDefined();
    expect(`${error?.message} ${error?.cause?.message ?? ""}`, label).toMatch(pattern);
  }

  it("a subject row can carry no declaration origin, detail, stage, or resolved material (the CHECK)", async () => {
    await apply();
    await expectCheckViolation({ origin: "declaration", stage: "match" }, "declaration origin");
    await expectCheckViolation({ detail: "Full name" }, "detail");
    // A stage on a non-declaration row trips the stage-presence pairing too;
    // Postgres reports whichever CHECK it evaluates first.
    await expectCheckViolation(
      { stage: "match" },
      "stage",
      /material_requests_(subject_kind|stage_presence)_check/,
    );
    await expectCheckViolation(
      {
        status: "fulfilled",
        resolution: "grant",
        resolvedMaterialId: materialId,
        resolvedAt: new Date(),
      },
      "resolved material",
    );
    expect(await requestRows()).toHaveLength(0);
  });

  it("born fulfilled/delegation when the pair's fold is full — the employer sees answered, the person keeps a receipt", async () => {
    // Default identity policy on_match: the mutual reach opened the name.
    await apply();
    const result = await fileIdentity();
    expect(result.autoAnswered).toBe(true);
    expect(result.request).toMatchObject({
      origin: "adhoc",
      kind: "identity",
      detail: null,
      stage: null,
      status: "fulfilled",
      resolution: "delegation",
      resolvedMaterialId: null,
    });
    expect(await inAppNotifications("material_request_answered")).toHaveLength(1);
    expect(await inAppNotifications("material_request_received")).toHaveLength(0);
    // The record read wrote nothing to the name's stream.
    expect(await nameEvents()).toHaveLength(1);
  });

  it.each<{ label: string; arrange: () => Promise<void> }>([
    {
      label: "private — the policy answers nothing automatically",
      arrange: async () => {
        await setIdentityPolicy("private");
        await apply();
      },
    },
    {
      label: "before reach — on_interview_passed right after applying",
      arrange: async () => {
        await setIdentityPolicy("on_interview_passed");
        await apply();
      },
    },
    {
      label: "non-retroactive — loosened to on_match only after the pair's reach",
      arrange: async () => {
        await setIdentityPolicy("private");
        await apply();
        await setIdentityPolicy("on_match");
      },
    },
    {
      label: "the person's own explicit withdrawal after the application grant",
      arrange: async () => {
        await apply();
        await withdrawName();
      },
    },
  ])("opens as a decision while the record is closed: $label", async ({ arrange }) => {
    await arrange();
    const before = (await nameEvents()).length;
    const result = await fileIdentity();
    expect(result.autoAnswered).toBe(false);
    expect(result.request).toMatchObject({ kind: "identity", status: "open", resolution: null });
    expect(await inAppNotifications("material_request_received")).toHaveLength(1);
    expect(await nameEvents()).toHaveLength(before);
    // One open name ask per pair × job — the same breakwater as a material.
    await expectRefusal(fileIdentity(), "already_open");
  });

  it("explicit sharing appends granted/full with null grant_trigger and marks fulfilled/grant even after withdrawal", async () => {
    await apply();
    await withdrawName();
    const filed = await fileIdentity();
    const before = await nameEvents();
    expect(before.at(-1)?.kind).toBe("withdrawn");

    const answered = await fulfillIdentityRequestByGrant(t.db, {
      requestId: filed.request.id,
      actorPersonId: candidate.id,
    });
    expect(answered.request).toMatchObject({
      status: "fulfilled",
      resolution: "grant",
      resolvedMaterialId: null,
    });
    const after = await nameEvents();
    expect(after).toHaveLength(before.length + 1);
    const grant = after.find((row) => !before.some((old) => old.id === row.id));
    expect(grant).toMatchObject({
      personToken: candidate.subjectToken,
      granteeOrganizationId: organizationId,
      kind: "granted",
      level: "full",
      grantTrigger: null,
      endTrigger: null,
    });
    // The fold now opens the name: the next ask is windless.
    const again = await fileIdentity();
    expect(again.autoAnswered).toBe(true);
    // The employer side heard the answer.
    expect(await inAppNotifications("material_request_resolved")).toHaveLength(1);
  });

  it("the answer verbs refuse the other subject's lane (a caller bug, not a refusal), and actor = subject holds", async () => {
    await setIdentityPolicy("private");
    await apply();
    const identity = await fileIdentity();
    const material = await fileMaterialRequest(
      t.db,
      context(),
      { jobId, personId: candidate.id, kind: "resume" },
      staff.id,
    );
    await expect(
      fulfillMaterialRequestByGrant(t.db, {
        requestId: identity.request.id,
        actorPersonId: candidate.id,
        sourceId: materialId,
      }),
    ).rejects.toBeInstanceOf(RangeError);
    await expect(
      fulfillIdentityRequestByGrant(t.db, {
        requestId: material.request.id,
        actorPersonId: candidate.id,
      }),
    ).rejects.toBeInstanceOf(RangeError);
    await expectRefusal(
      fulfillIdentityRequestByGrant(t.db, {
        requestId: identity.request.id,
        actorPersonId: staff.id,
      }),
      "not_self",
    );
    expect(await nameEvents()).toHaveLength(0);
    expect((await requestRows()).every((row) => row.status === "open")).toBe(true);
  });

  it("declining changes only the row without a consent event", async () => {
    await setIdentityPolicy("private");
    await apply();
    const filed = await fileIdentity();
    expect(first(await requestRows()).status).toBe("open");

    const declined = await declineMaterialRequest(t.db, {
      requestId: filed.request.id,
      actorPersonId: candidate.id,
    });
    expect(declined.request.status).toBe("declined");
    expect(await nameEvents()).toHaveLength(0);
    expect(await consentEvents()).toHaveLength(0);
    // The name stays closed: a re-ask is a new human round and opens again.
    const again = await fileIdentity();
    expect(again.autoAnswered).toBe(false);
  });
});

describe("the contact share request — one grammar for a channel", () => {
  type ContactSubject = "email" | "phone";
  type Policy = "private" | "on_match" | "on_scheduling" | "on_interview_passed";

  beforeEach(async () => {
    // The sign-in email doubles as the contact email (D-005) — the fixture
    // person has one; the number is registered per test.
    await t.db
      .update(persons)
      .set({ email: "kouho-taro@example.com" })
      .where(eq(persons.id, candidate.id));
  });

  async function setContactPolicy(subject: ContactSubject, policy: Policy): Promise<void> {
    await setDisclosurePolicy(t.db, {
      personId: candidate.id,
      actorPersonId: candidate.id,
      subject,
      policy,
    });
  }

  /** The verified number, planted directly — tests are outside the choke sweep. */
  async function registerPhone(contactUse: boolean): Promise<void> {
    await t.db
      .update(persons)
      .set({ phone: "+818012345678", phoneContactUse: contactUse })
      .where(eq(persons.id, candidate.id));
  }

  /** Apply → interviewing → a proposed slot: the scheduling reach (the contact defaults' fire point). */
  async function reachScheduling(): Promise<void> {
    const { candidacy } = await apply();
    await transitionCandidacy(t.db, staffRecordViewer(context()), {
      candidacyId: candidacy.id,
      to: "interviewing",
    });
    await proposeInterviewSlot(t.db, context(), {
      candidacyId: candidacy.id,
      startsAt: daysFromNow(3),
    });
  }

  async function fileContact(subject: ContactSubject) {
    return await fileMaterialRequest(
      t.db,
      context(),
      { jobId, personId: candidate.id, kind: subject },
      staff.id,
    );
  }

  async function ledgerRows() {
    return await t.db.select().from(contactShareRecords);
  }

  async function policyRows() {
    return await t.db.select().from(disclosurePolicyRecords);
  }

  it("a contact row can carry no declaration origin, detail, stage, or resolved material (the CHECK)", async () => {
    await apply();
    const violation = async (
      values: Partial<typeof materialRequests.$inferInsert>,
      label: string,
      pattern = /material_requests_subject_kind_check/,
    ) => {
      const error = await t.db
        .insert(materialRequests)
        .values({
          organizationId,
          jobId,
          personId: candidate.id,
          origin: "adhoc",
          kind: "phone",
          ...values,
        })
        .then(
          () => undefined,
          (e: unknown) => e as Error & { cause?: Error },
        );
      expect(error, label).toBeDefined();
      expect(`${error?.message} ${error?.cause?.message ?? ""}`, label).toMatch(pattern);
    };
    await violation({ origin: "declaration", stage: "match" }, "declaration origin");
    await violation({ detail: "Mobile" }, "detail");
    await violation(
      { stage: "match" },
      "stage",
      /material_requests_(subject_kind|stage_presence)_check/,
    );
    await violation(
      {
        status: "fulfilled",
        resolution: "grant",
        resolvedMaterialId: materialId,
        resolvedAt: new Date(),
      },
      "resolved material",
    );
    expect(await requestRows()).toHaveLength(0);
  });

  it("born fulfilled/delegation when the ledger already holds the (pair, subject) row — the default and a contact-use number at scheduling", async () => {
    await registerPhone(true);
    await reachScheduling();
    expect((await ledgerRows()).map((row) => row.subject).sort()).toEqual(["email", "phone"]);
    for (const subject of ["email", "phone"] as const) {
      const result = await fileContact(subject);
      expect(result.autoAnswered, subject).toBe(true);
      expect(result.request, subject).toMatchObject({
        origin: "adhoc",
        kind: subject,
        detail: null,
        stage: null,
        status: "fulfilled",
        resolution: "delegation",
        resolvedMaterialId: null,
      });
    }
    expect(await inAppNotifications("material_request_answered")).toHaveLength(2);
    expect(await inAppNotifications("material_request_received")).toHaveLength(0);
    // The record read wrote nothing to the ledger.
    expect(await ledgerRows()).toHaveLength(2);
  });

  it.each<{ label: string; subject: ContactSubject; arrange: () => Promise<void> }>([
    {
      label: "email private — the policy answers nothing automatically",
      subject: "email",
      arrange: async () => {
        await setContactPolicy("email", "private");
        await reachScheduling();
      },
    },
    {
      label: "phone private",
      subject: "phone",
      arrange: async () => {
        await registerPhone(true);
        await setContactPolicy("phone", "private");
        await reachScheduling();
      },
    },
    {
      label: "non-retroactive — the number registered only after the scheduling reach",
      subject: "phone",
      arrange: async () => {
        await reachScheduling();
        await registerPhone(true);
      },
    },
    {
      label: "an auth-only number (D-014) is outside the sharing world",
      subject: "phone",
      arrange: async () => {
        await registerPhone(false);
        await reachScheduling();
      },
    },
    {
      label: "no number at all — the ask is still an ask",
      subject: "phone",
      arrange: async () => {
        await reachScheduling();
      },
    },
  ])("opens as a decision while the ledger has no row: $label", async ({ subject, arrange }) => {
    await arrange();
    const before = (await ledgerRows()).length;
    const result = await fileContact(subject);
    expect(result.autoAnswered).toBe(false);
    expect(result.request).toMatchObject({ kind: subject, status: "open", resolution: null });
    expect(await inAppNotifications("material_request_received")).toHaveLength(1);
    expect(await ledgerRows()).toHaveLength(before);
    // One open ask per pair × job × channel — the same breakwater as a material.
    await expectRefusal(fileContact(subject), "already_open");
  });

  it("sharing under private policy writes one request grant and marks fulfilled/grant without changing policy", async () => {
    await setContactPolicy("email", "private");
    await reachScheduling();
    const filed = await fileContact("email");
    const policiesBefore = await policyRows();
    expect(await ledgerRows()).toHaveLength(0);

    const answered = await fulfillContactRequestByGrant(t.db, {
      requestId: filed.request.id,
      actorPersonId: candidate.id,
    });
    expect(answered.request).toMatchObject({
      status: "fulfilled",
      resolution: "grant",
      resolvedMaterialId: null,
    });
    const rows = await ledgerRows();
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({
      personToken: candidate.subjectToken,
      granteeOrganizationId: organizationId,
      subject: "email",
      grantTrigger: "request",
    });
    // The answer is not a setting: the policy stream is untouched and still private.
    expect(await policyRows()).toEqual(policiesBefore);
    // The ledger now answers the channel: the next ask is windless.
    const again = await fileContact("email");
    expect(again.autoAnswered).toBe(true);
    expect(await ledgerRows()).toHaveLength(1);
    // The employer side heard the answer.
    expect(await inAppNotifications("material_request_resolved")).toHaveLength(1);
  });

  it.each<{ label: string; arrange: () => Promise<void> }>([
    {
      label: "no number → registered as contact-use",
      arrange: async () => {},
    },
    {
      label: "auth-only number → promoted to contact use",
      arrange: () => registerPhone(false),
    },
  ])(
    "rejects phone sharing with contact_not_registered and no writes until registration: $label",
    async ({ arrange }) => {
      await arrange();
      await reachScheduling();
      const filed = await fileContact("phone");
      await expectRefusal(
        fulfillContactRequestByGrant(t.db, {
          requestId: filed.request.id,
          actorPersonId: candidate.id,
        }),
        "contact_not_registered",
      );
      // The default email grant rode the scheduling reach; the phone has no row.
      const phoneRows = async () => (await ledgerRows()).filter((row) => row.subject === "phone");
      expect(await phoneRows()).toHaveLength(0);
      expect(first(await requestRows()).status).toBe("open");
      expect(await inAppNotifications("material_request_resolved")).toHaveLength(0);

      // Registration and a loosened policy alone write nothing toward the
      // pair (non-retroactive): the open row waits for the person's own answer.
      await registerPhone(true);
      await setContactPolicy("phone", "on_match");
      expect(await phoneRows()).toHaveLength(0);
      expect(first(await requestRows()).status).toBe("open");

      const answered = await fulfillContactRequestByGrant(t.db, {
        requestId: filed.request.id,
        actorPersonId: candidate.id,
      });
      expect(answered.request).toMatchObject({ status: "fulfilled", resolution: "grant" });
      expect(await phoneRows()).toMatchObject([{ subject: "phone", grantTrigger: "request" }]);
    },
  );

  it("the answer verbs refuse another subject's lane (a caller bug), and actor = subject holds", async () => {
    await setContactPolicy("email", "private");
    await setIdentityPolicyPrivate();
    await reachScheduling();
    const email = await fileContact("email");
    const identity = await fileMaterialRequest(
      t.db,
      context(),
      { jobId, personId: candidate.id, kind: "identity" },
      staff.id,
    );
    const material = await fileMaterialRequest(
      t.db,
      context(),
      { jobId, personId: candidate.id, kind: "resume" },
      staff.id,
    );
    for (const requestId of [identity.request.id, material.request.id]) {
      await expect(
        fulfillContactRequestByGrant(t.db, { requestId, actorPersonId: candidate.id }),
      ).rejects.toBeInstanceOf(RangeError);
    }
    await expect(
      fulfillIdentityRequestByGrant(t.db, {
        requestId: email.request.id,
        actorPersonId: candidate.id,
      }),
    ).rejects.toBeInstanceOf(RangeError);
    await expect(
      fulfillMaterialRequestByGrant(t.db, {
        requestId: email.request.id,
        actorPersonId: candidate.id,
        sourceId: materialId,
      }),
    ).rejects.toBeInstanceOf(RangeError);
    await expectRefusal(
      fulfillContactRequestByGrant(t.db, {
        requestId: email.request.id,
        actorPersonId: staff.id,
      }),
      "not_self",
    );
    expect(await ledgerRows()).toHaveLength(0);
    expect((await requestRows()).every((row) => row.status === "open")).toBe(true);
  });

  async function setIdentityPolicyPrivate(): Promise<void> {
    await setDisclosurePolicy(t.db, {
      personId: candidate.id,
      actorPersonId: candidate.id,
      subject: "identity",
      policy: "private",
    });
  }

  it("declining changes only the row and leaves the ledger empty", async () => {
    await setContactPolicy("email", "private");
    await reachScheduling();
    const filed = await fileContact("email");
    expect(first(await requestRows()).status).toBe("open");

    const declined = await declineMaterialRequest(t.db, {
      requestId: filed.request.id,
      actorPersonId: candidate.id,
    });
    expect(declined.request.status).toBe("declined");
    expect(await ledgerRows()).toHaveLength(0);
    expect(await consentEvents()).toHaveLength(0);
    // The channel stays closed: a re-ask is a new human round and opens again.
    const again = await fileContact("email");
    expect(again.autoAnswered).toBe(false);
  });
});

describe("the seat readers say the agreed terms (ADR-0229)", () => {
  /**
   * The pair's chat (the mutual on the job opened it, with the job's record
   * behind it), then the agreed terms recorded by the staff member and
   * answered `proceed` — the seat the offer's name ask is filed on.
   */
  async function seedAgreedTerms(): Promise<string> {
    await apply();
    const room = await findOpenThreadForPair(t.db, { organizationId, personId: candidate.id });
    if (room === undefined) throw new Error("the mutual did not open the pair's chat");
    const { agreementId } = await recordAgreement(t.db, context(), {
      actorPersonId: staff.id,
      threadId: room.id,
    });
    await answerAgreement(t.db, {
      personToken: candidate.subjectToken,
      agreementId,
      answer: "proceed",
    });
    return agreementId;
  }

  /** The offer's name ask on the seat (the `transitionCandidacy(offered)` filing, stood up directly). */
  async function fileNameAskOn(agreementId: string): Promise<string> {
    return first(
      await t.db
        .insert(materialRequests)
        .values({
          organizationId,
          ...seatColumns({ kind: "agreement", agreementId }),
          personId: candidate.id,
          origin: "offer",
          kind: "identity",
        })
        .returning(),
    ).id;
  }

  it("listMaterialRequestsForSeat reads the agreement seat's ask as {jobId: null, agreementId} and the job arm reads only the job's rows — the pair reader unchanged", async () => {
    const agreementId = await seedAgreedTerms();
    const nameAskId = await fileNameAskOn(agreementId);
    const onJob = await fileMaterialRequest(
      t.db,
      context(),
      { jobId, personId: candidate.id, kind: "resume" },
      staff.id,
    );

    const onAgreement = await listMaterialRequestsForSeat(t.db, context(), {
      seat: { kind: "agreement", agreementId },
      personId: candidate.id,
    });
    expect(onAgreement).toMatchObject([
      {
        id: nameAskId,
        jobId: null,
        agreementId,
        origin: "offer",
        kind: "identity",
        status: "open",
      },
    ]);
    const jobSeat = await listMaterialRequestsForSeat(t.db, context(), {
      seat: { kind: "job", jobId },
      personId: candidate.id,
    });
    expect(jobSeat).toMatchObject([
      { id: onJob.request.id, jobId, agreementId: null, origin: "adhoc", kind: "resume" },
    ]);
    expect(
      await listMaterialRequestsForPair(t.db, context(), { jobId, personId: candidate.id }),
    ).toEqual(jobSeat);
    // A garbage or foreign seat yields the empty list on either arm.
    expect(
      await listMaterialRequestsForSeat(t.db, context(), {
        seat: { kind: "agreement", agreementId: crypto.randomUUID() },
        personId: candidate.id,
      }),
    ).toEqual([]);
    expect(
      await listMaterialRequestsForSeat(t.db, context(), {
        seat: { kind: "agreement", agreementId: "garbage" },
        personId: candidate.id,
      }),
    ).toEqual([]);
  });

  it("listMaterialRequestHistoryForPerson lists the ask on the agreed terms beside the job seat's rows — {jobId: null, agreementId, jobTitle: null}, newest first, the job row byte-identical", async () => {
    const agreementId = await seedAgreedTerms();
    const onJob = await fileMaterialRequest(
      t.db,
      context(),
      { jobId, personId: candidate.id, kind: "resume" },
      staff.id,
    );
    const nameAskId = await fileNameAskOn(agreementId);
    const history = await listMaterialRequestHistoryForPerson(t.db, candidate.id);
    expect(history).toMatchObject([
      {
        id: nameAskId,
        jobId: null,
        agreementId,
        jobTitle: null,
        organizationName: "Hiring Ltd.",
        origin: "offer",
        kind: "identity",
        status: "open",
      },
      {
        id: onJob.request.id,
        jobId,
        agreementId: null,
        jobTitle: "Founding Engineer",
        organizationName: "Hiring Ltd.",
        origin: "adhoc",
        kind: "resume",
      },
    ]);
  });

  it("seatHasMaterialRelationship is the candidacy on the seat: false on the agreed terms until a record opens there, true after — the job arm unchanged", async () => {
    const agreementId = await seedAgreedTerms();
    const seat = { kind: "agreement", agreementId } as const;
    expect(
      await seatHasMaterialRelationship(t.db, context(), { seat, personId: candidate.id }),
    ).toBe(false);
    await withTransaction(t.db, (tx) =>
      ensureCandidacyCore(tx, context(), {
        personId: candidate.id,
        seat,
        occurredAt: new Date(),
      }),
    );
    expect(
      await seatHasMaterialRelationship(t.db, context(), { seat, personId: candidate.id }),
    ).toBe(true);
    // Another person, a garbage id, another organization: no container.
    expect(await seatHasMaterialRelationship(t.db, context(), { seat, personId: staff.id })).toBe(
      false,
    );
    expect(
      await seatHasMaterialRelationship(t.db, context(), {
        seat: { kind: "agreement", agreementId: "garbage" },
        personId: candidate.id,
      }),
    ).toBe(false);
    expect(
      await seatHasMaterialRelationship(
        t.db,
        { organizationId: otherOrganizationId },
        { seat, personId: candidate.id },
      ),
    ).toBe(false);
    expect(
      await seatHasMaterialRelationship(t.db, context(), {
        seat: { kind: "job", jobId },
        personId: candidate.id,
      }),
    ).toBe(true);
    expect(
      await pairHasMaterialRelationship(t.db, context(), { jobId, personId: candidate.id }),
    ).toBe(true);
  });

  it("listMaterialRequestsPage carries the agreed-terms row beside the job's, newest first, with a null job title", async () => {
    const agreementId = await seedAgreedTerms();
    const nameAskId = await fileNameAskOn(agreementId);
    const onJob = await fileMaterialRequest(
      t.db,
      context(),
      { jobId, personId: candidate.id, kind: "resume" },
      staff.id,
    );
    const page = await listMaterialRequestsPage(t.db, { personId: candidate.id }, { limit: 10 });
    expect(page.entries.map((entry) => entry.id)).toEqual([onJob.request.id, nameAskId]);
    expect(page.entries[0]).toMatchObject({
      jobId,
      agreementId: null,
      jobTitle: "Founding Engineer",
      organizationName: "Hiring Ltd.",
    });
    expect(page.entries[1]).toMatchObject({
      jobId: null,
      agreementId,
      jobTitle: null,
      organizationName: "Hiring Ltd.",
      origin: "offer",
      kind: "identity",
      status: "open",
      resolvedMaterialLabel: null,
    });
    expect(page.nextCursor).toBeNull();
    // The cursor walks over the seat boundary in the same total order.
    const page1 = await listMaterialRequestsPage(t.db, { personId: candidate.id }, { limit: 1 });
    expect(page1.entries.map((entry) => entry.id)).toEqual([onJob.request.id]);
    const page2 = await listMaterialRequestsPage(
      t.db,
      { personId: candidate.id },
      {
        limit: 1,
        ...(page1.nextCursor !== null && { cursor: page1.nextCursor }),
      },
    );
    expect(page2.entries.map((entry) => entry.id)).toEqual([nameAskId]);
    expect(page2.nextCursor).toBeNull();
  });
});

describe("the organization's stage for the name and for contact details", () => {
  type Subject = "identity" | "email" | "phone";
  let otherJobId: string;

  beforeEach(async () => {
    otherJobId = await seedJob([]);
    await t.db
      .update(persons)
      .set({ email: "kouho-taro@example.com" })
      .where(eq(persons.id, candidate.id));
  });

  async function setStages(stages: {
    nameRequestStage?: "match" | "scheduling" | "interview_passed" | null;
    contactRequestStage?: "match" | "scheduling" | null;
  }): Promise<void> {
    await t.db.update(organizations).set(stages).where(eq(organizations.id, organizationId));
  }

  async function keepClosed(...subjects: Subject[]): Promise<void> {
    for (const subject of subjects) {
      await setDisclosurePolicy(t.db, {
        personId: candidate.id,
        actorPersonId: candidate.id,
        subject,
        policy: "private",
      });
    }
  }

  /**
   * Every request of the pair, oldest first: origin, kind, status and seat.
   * Requests filed in one transaction share their instant, so the kind
   * orders them.
   */
  async function asks() {
    return (await requestRows())
      .sort((a, b) => a.createdAt.getTime() - b.createdAt.getTime() || a.kind.localeCompare(b.kind))
      .map((row) => ({
        origin: row.origin,
        kind: row.kind,
        status: row.status,
        jobId: row.jobId,
        agreementId: row.agreementId,
      }));
  }

  async function stageAsks() {
    return (await asks()).filter((row) => row.origin === "company_stage");
  }

  async function stageAskId(kind: Subject): Promise<string> {
    const row = (await requestRows()).find(
      (request) =>
        request.origin === "company_stage" && request.kind === kind && request.status === "open",
    );
    if (row === undefined)
      throw new Error(`no open request for ${kind} at the organization's stage`);
    return row.id;
  }

  async function moveTo(candidacyId: string, to: "interviewing" | "offered"): Promise<void> {
    await transitionCandidacy(t.db, staffRecordViewer(context()), { candidacyId, to });
  }

  it("files nothing while a request for the item is open or declined on the pair, from a staff member's hand on another job's seat", async () => {
    await keepClosed("identity");
    await apply(otherJobId);
    const hand = await fileMaterialRequest(
      t.db,
      context(),
      { jobId: otherJobId, personId: candidate.id, kind: "identity" },
      staff.id,
    );
    expect(hand.request.status).toBe("open");
    await setStages({ nameRequestStage: "match" });
    const { candidacy } = await apply();
    expect(await stageAsks()).toEqual([]);
    await declineMaterialRequest(t.db, {
      requestId: hand.request.id,
      actorPersonId: candidate.id,
    });
    await moveTo(candidacy.id, "interviewing");
    await proposeInterviewSlot(t.db, context(), {
      candidacyId: candidacy.id,
      startsAt: daysFromNow(3),
    });
    expect(await asks()).toEqual([
      {
        origin: "adhoc",
        kind: "identity",
        status: "declined",
        jobId: otherJobId,
        agreementId: null,
      },
    ]);
    expect(await inAppNotifications("material_request_received")).toHaveLength(1);
  });

  it("a declined request stays declined: no later stage and no other selection asks again, and only the offer's own request follows", async () => {
    await keepClosed("identity");
    await setStages({ nameRequestStage: "match" });
    const { candidacy } = await apply();
    expect(await stageAsks()).toEqual([
      { origin: "company_stage", kind: "identity", status: "open", jobId, agreementId: null },
    ]);
    await declineMaterialRequest(t.db, {
      requestId: await stageAskId("identity"),
      actorPersonId: candidate.id,
    });
    // Declining wrote no consent: the name is still closed.
    expect(await t.db.select().from(consentRecords)).toEqual([]);
    // A second selection with the same organization reaches the stage.
    await apply(otherJobId);
    // The first selection goes on, stage after stage: no step is refused.
    await moveTo(candidacy.id, "interviewing");
    await proposeInterviewSlot(t.db, context(), {
      candidacyId: candidacy.id,
      startsAt: daysFromNow(3),
    });
    expect(await asks()).toEqual([
      { origin: "company_stage", kind: "identity", status: "declined", jobId, agreementId: null },
    ]);
    await moveTo(candidacy.id, "offered");
    // The offer's own request is a new event (ADR-0200); the stage's request is not repeated.
    expect(await asks()).toEqual([
      { origin: "company_stage", kind: "identity", status: "declined", jobId, agreementId: null },
      { origin: "offer", kind: "identity", status: "open", jobId, agreementId: null },
    ]);
    expect(await t.db.select().from(consentRecords)).toEqual([]);
  });

  it("asks once across two selections, and asks again only after an answered request when the name has closed again", async () => {
    await keepClosed("identity");
    await setStages({ nameRequestStage: "match" });
    await apply();
    await apply(otherJobId);
    expect(await stageAsks()).toEqual([
      { origin: "company_stage", kind: "identity", status: "open", jobId, agreementId: null },
    ]);
    await fulfillIdentityRequestByGrant(t.db, {
      requestId: await stageAskId("identity"),
      actorPersonId: candidate.id,
    });
    // The name is open: a third selection files nothing.
    const thirdJobId = await seedJob([]);
    await apply(thirdJobId);
    expect(await stageAsks()).toHaveLength(1);
    // The person closes the name again; the next selection that reaches the stage asks.
    await withdrawConsent(t.db, {
      personId: candidate.id,
      actorPersonId: candidate.id,
      granteeOrganizationId: organizationId,
    });
    const fourthJobId = await seedJob([]);
    await apply(fourthJobId);
    expect(await stageAsks()).toEqual([
      { origin: "company_stage", kind: "identity", status: "fulfilled", jobId, agreementId: null },
      {
        origin: "company_stage",
        kind: "identity",
        status: "open",
        jobId: fourthJobId,
        agreementId: null,
      },
    ]);
  });

  it("the confirmed interview adds no second request for a channel, and its cancellation leaves the stage's requests", async () => {
    await keepClosed("email", "phone");
    await setStages({ contactRequestStage: "match" });
    const { candidacy } = await apply();
    const filed = [
      { origin: "company_stage", kind: "email", status: "open", jobId, agreementId: null },
      { origin: "company_stage", kind: "phone", status: "open", jobId, agreementId: null },
    ];
    expect(await asks()).toEqual(filed);
    await moveTo(candidacy.id, "interviewing");
    const slot = await seedInterviewSlotForTest(t.db, context(), {
      candidacyId: candidacy.id,
      startsAt: daysFromNow(3),
    });
    await confirmInterviewSlot(t.db, context(), { slotId: slot.id });
    expect(await asks()).toEqual(filed);
    await cancelInterviewSlot(t.db, context(), { slotId: slot.id });
    expect(await asks()).toEqual(filed);
    expect(await t.db.select().from(contactShareRecords)).toEqual([]);
  });

  it("files the request on the seat of agreed terms when the reach happens there", async () => {
    await apply();
    const room = await findOpenThreadForPair(t.db, { organizationId, personId: candidate.id });
    if (room === undefined) throw new Error("the mutual did not open the pair's chat");
    const { agreementId } = await recordAgreement(t.db, context(), {
      actorPersonId: staff.id,
      threadId: room.id,
    });
    await answerAgreement(t.db, {
      personToken: candidate.subjectToken,
      agreementId,
      answer: "proceed",
    });
    const seat = { kind: "agreement", agreementId } as const;
    const { candidacy } = await withTransaction(t.db, (tx) =>
      ensureCandidacyCore(tx, context(), {
        personId: candidate.id,
        seat,
        occurredAt: new Date(),
      }),
    );
    // The match on the job opened the name by the person's default; close it again.
    await withdrawConsent(t.db, {
      personId: candidate.id,
      actorPersonId: candidate.id,
      granteeOrganizationId: organizationId,
    });
    await keepClosed("email", "phone");
    await setStages({ nameRequestStage: "interview_passed", contactRequestStage: "scheduling" });
    await moveTo(candidacy.id, "interviewing");
    expect(await asks()).toEqual([]);
    await moveTo(candidacy.id, "offered");
    // The stage's requests for the channels sit on the seat of the agreed
    // terms. The name is asked once there, by the request of the offered stage.
    expect(await asks()).toEqual([
      { origin: "company_stage", kind: "email", status: "open", jobId: null, agreementId },
      { origin: "offer", kind: "identity", status: "open", jobId: null, agreementId },
      { origin: "company_stage", kind: "phone", status: "open", jobId: null, agreementId },
    ]);
    const received = await inAppNotifications("material_request_received");
    expect(received).toHaveLength(3);
    for (const notification of received) {
      expect(notification).toMatchObject({
        recipientToken: candidate.subjectToken,
        addressedTo: "candidate",
      });
    }
  });

  it("the tables hold the rule against a write that skips the function", async () => {
    await apply();
    await apply(otherJobId);
    const base = { organizationId, personId: candidate.id, origin: "company_stage" as const };
    const violation = async (values: typeof materialRequests.$inferInsert): Promise<string> => {
      const error = await t.db
        .insert(materialRequests)
        .values(values)
        .then(
          () => undefined,
          (e: unknown) => e as Error & { cause?: Error },
        );
      return `${error?.message} ${error?.cause?.message ?? ""}`;
    };
    await t.db.insert(materialRequests).values({ ...base, jobId, kind: "identity" });
    // A second request for the item, on another seat, while the first is open.
    expect(await violation({ ...base, jobId: otherJobId, kind: "identity" })).toMatch(
      /material_requests_company_stage_unique/,
    );
    // The organization's stage never asks for a document, and carries no stage or note.
    expect(await violation({ ...base, jobId, kind: "resume" })).toMatch(
      /material_requests_company_stage_kind_check/,
    );
    expect(await violation({ ...base, jobId, kind: "email", stage: "match" })).toMatch(
      /material_requests_(subject_kind|stage_presence)_check/,
    );
    expect(await violation({ ...base, jobId, kind: "email", note: "Please" })).toMatch(
      /material_requests_note_origin_check/,
    );
  });
});

import { repeatUpgrade } from "./testing/initial-schema";
import type { CandidateProfile } from "@matchwire/schema";
import { eq, sql } from "drizzle-orm";
import { staffRecordViewer } from "./person-record-visibility";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { endSelection, transitionCandidacy } from "./candidacies";
import { grantConsent } from "./consent";
import { setDisclosurePolicy } from "./disclosure-policy";
import { recordInterest } from "./interests";
import {
  cancelInterviewSlot,
  confirmInterviewSlot,
  proposeInterviewSlot,
  proposeConversationInterviewSlot,
  recordInterviewVerdict,
} from "./interview-slots";
import {
  getMaterialDisclosureOverviewForPerson,
  getMaterialPrivacySummaryForPerson,
  grantMaterialShare,
  listDisclosedMaterialsForOrganization,
  MaterialConsentRefusedError,
  resolveMaterialMilestone,
  setMaterialDisclosurePolicy,
  withdrawMaterialShare,
} from "./material-disclosure";
import { sweepEndedSharing } from "./sharing-end";
import {
  consentRecords,
  contactShareRecords,
  disclosureEvents,
  interviewSlots,
  jobs,
  matchOutcomes,
  materialConsentRecords,
  materialRequests,
  notificationDeliveries,
  organizations,
  type Person,
  persons,
  profileImportSources,
} from "./schema";
import {
  createTestDb,
  first,
  type TestDb,
  truncateAll,
  openCandidacyForTest,
  seedInterviewSlotForTest,
  reachMutualForTest,
} from "./testing/harness";
import { CANDIDATE_PROFILE_VERSION, JOB_POSTING_VERSION } from "@matchwire/schema";

/**
 * Real-database tests for the ADR-0159 material-disclosure choke: the three
 * consent verbs (typed zero-write refusals, append + `opened` recording) and
 * the monotone milestone resolver over the real selection writers.
 */

const resume = { schemaVersion: CANDIDATE_PROFILE_VERSION, basics: { name: "Test Person" } };

const daysFromNow = (days: number) => new Date(Date.now() + days * 24 * 60 * 60 * 1000);

let t: TestDb;
let organizationId: string;
let granteeOrganizationId: string;
let owner: Person;
let stranger: Person;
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
    await t.db.insert(organizations).values({ name: "Materials Pair Ltd." }).returning(),
  ).id;
  granteeOrganizationId = first(
    await t.db.insert(organizations).values({ name: "Disclosure Ltd." }).returning(),
  ).id;
  owner = await seedPerson("Taro Materials");
  stranger = await seedPerson("Jiro Other");
  jobId = await seedJob();
  materialId = await seedMaterial(owner.id);
});

async function seedPerson(name: string): Promise<Person> {
  return first(
    await t.db
      .insert(persons)
      .values({ name, resume: resume as CandidateProfile })
      .returning(),
  );
}

async function seedJob(): Promise<string> {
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
        },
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

async function seedUrlImport(personId: string): Promise<string> {
  return first(
    await t.db
      .insert(profileImportSources)
      .values({
        personId,
        kind: "url",
        ref: "https://portfolio.example/works",
        label: "Portfolio",
        status: "queued",
      })
      .returning(),
  ).id;
}

/**
 * Whole-profile full toward one organization (the R3 floor every material
 * open rides).
 */
async function grantFullVisibility(personId: string, toOrganizationId: string): Promise<void> {
  await grantConsent(t.db, {
    personId,
    actorPersonId: personId,
    granteeOrganizationId: toOrganizationId,
    level: "full",
  });
}

async function tableCounts() {
  return {
    consents: (await t.db.select().from(materialConsentRecords)).length,
    disclosures: (await t.db.select().from(disclosureEvents)).length,
    notifications: (await t.db.select().from(notificationDeliveries)).length,
  };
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
  expect(error, label).toBeInstanceOf(MaterialConsentRefusedError);
  expect((error as MaterialConsentRefusedError).reason, label).toBe(reason);
}

describe("choke verbs: typed refusals write nothing", () => {
  it("refuses all three verbs for URL and legacy LAPRAS rows as material_not_found", async () => {
    const urlId = await seedUrlImport(owner.id);
    const laprasId = first(
      await t.db
        .insert(profileImportSources)
        .values({
          personId: owner.id,
          kind: "lapras",
          ref: "lapras",
          label: "LAPRAS",
          status: "drafted",
        })
        .returning(),
    ).id;
    for (const excludedId of [urlId, laprasId]) {
      await expectRefusal(
        setMaterialDisclosurePolicy(t.db, {
          personId: owner.id,
          actorPersonId: owner.id,
          materialId: excludedId,
          policy: "on_match",
        }),
        "material_not_found",
      );
      await expectRefusal(
        grantMaterialShare(t.db, {
          personId: owner.id,
          actorPersonId: owner.id,
          materialId: excludedId,
          granteeOrganizationId,
        }),
        "material_not_found",
      );
      await expectRefusal(
        withdrawMaterialShare(t.db, {
          personId: owner.id,
          actorPersonId: owner.id,
          materialId: excludedId,
          granteeOrganizationId,
        }),
        "material_not_found",
      );
    }
    expect(await tableCounts()).toEqual({ consents: 0, disclosures: 0, notifications: 0 });
  });
  it("refuses not_self before any DB access, for all three verbs", async () => {
    await expectRefusal(
      setMaterialDisclosurePolicy(t.db, {
        personId: owner.id,
        actorPersonId: stranger.id,
        materialId,
        policy: "on_match",
      }),
      "not_self",
      "setPolicy",
    );
    await expectRefusal(
      grantMaterialShare(t.db, {
        personId: owner.id,
        actorPersonId: stranger.id,
        materialId,
        granteeOrganizationId,
      }),
      "not_self",
      "grant",
    );
    await expectRefusal(
      withdrawMaterialShare(t.db, {
        personId: owner.id,
        actorPersonId: stranger.id,
        materialId,
        granteeOrganizationId,
      }),
      "not_self",
      "withdraw",
    );
    // A mismatch of two garbage ids still refuses not_self (no existence oracle).
    await expectRefusal(
      setMaterialDisclosurePolicy(t.db, {
        personId: "garbage-a",
        actorPersonId: "garbage-b",
        materialId,
        policy: "private",
      }),
      "not_self",
      "garbage ids",
    );
    expect(await tableCounts()).toEqual({ consents: 0, disclosures: 0, notifications: 0 });
  });

  it("refuses person_not_found for garbage and missing person ids alike", async () => {
    for (const personId of ["not-a-uuid", crypto.randomUUID()]) {
      await expectRefusal(
        setMaterialDisclosurePolicy(t.db, {
          personId,
          actorPersonId: personId,
          materialId,
          policy: "on_match",
        }),
        "person_not_found",
        personId,
      );
    }
    expect(await tableCounts()).toEqual({ consents: 0, disclosures: 0, notifications: 0 });
  });

  it("refuses material_not_found for garbage, missing, and foreign materials alike", async () => {
    const foreign = await seedMaterial(stranger.id);
    for (const [target, label] of [
      ["not-a-uuid", "garbage"],
      [crypto.randomUUID(), "missing"],
      [foreign, "foreign"],
    ] as const) {
      await expectRefusal(
        setMaterialDisclosurePolicy(t.db, {
          personId: owner.id,
          actorPersonId: owner.id,
          materialId: target,
          policy: "on_match",
        }),
        "material_not_found",
        `setPolicy ${label}`,
      );
      await expectRefusal(
        grantMaterialShare(t.db, {
          personId: owner.id,
          actorPersonId: owner.id,
          materialId: target,
          granteeOrganizationId,
        }),
        "material_not_found",
        `grant ${label}`,
      );
    }
    expect(await tableCounts()).toEqual({ consents: 0, disclosures: 0, notifications: 0 });
  });

  it("refuses grantee_not_found for garbage and missing organizations alike", async () => {
    for (const grantee of ["not-a-uuid", crypto.randomUUID()]) {
      await expectRefusal(
        withdrawMaterialShare(t.db, {
          personId: owner.id,
          actorPersonId: owner.id,
          materialId,
          granteeOrganizationId: grantee,
        }),
        "grantee_not_found",
        grantee,
      );
    }
    expect(await tableCounts()).toEqual({ consents: 0, disclosures: 0, notifications: 0 });
  });

  it("accepts the session-anchor organization as a grantee (persons are org-less — no own-org axis)", async () => {
    // A candidate session's DisclosureContext anchors on SOME org — often the
    // very employer being engaged; sharing toward it must work.
    await grantMaterialShare(t.db, {
      personId: owner.id,
      actorPersonId: owner.id,
      materialId,
      granteeOrganizationId: organizationId,
    });
    expect((await tableCounts()).consents).toBe(1);
  });
});

describe("choke verbs: appends and the grant's opened record", () => {
  it("excludes legacy URL consent history from the candidate-facing overview", async () => {
    const urlId = await seedUrlImport(owner.id);
    await setMaterialDisclosurePolicy(t.db, {
      personId: owner.id,
      actorPersonId: owner.id,
      materialId,
      policy: "on_match",
    });
    await t.db.insert(materialConsentRecords).values([
      {
        provenance: "provided",
        occurredAt: new Date(),
        personToken: owner.subjectToken,
        materialId: urlId,
        kind: "policy_set",
        policy: "on_scheduling",
      },
      {
        provenance: "provided",
        occurredAt: new Date(),
        personToken: owner.subjectToken,
        materialId: urlId,
        granteeOrganizationId,
        kind: "company_granted",
      },
    ]);

    const overview = await getMaterialDisclosureOverviewForPerson(t.db, owner.id);
    expect(overview).not.toBeNull();
    expect([...overview!.keys()]).toEqual([materialId]);
    expect(overview!.get(materialId)?.policy).toBe("on_match");
    expect(overview!.has(urlId)).toBe(false);
  });

  it("setMaterialDisclosurePolicy appends a policy_set row; every call appends", async () => {
    await setMaterialDisclosurePolicy(t.db, {
      personId: owner.id,
      actorPersonId: owner.id,
      materialId,
      policy: "on_scheduling",
    });
    await setMaterialDisclosurePolicy(t.db, {
      personId: owner.id,
      actorPersonId: owner.id,
      materialId,
      policy: "private",
    });
    const rows = await t.db.select().from(materialConsentRecords);
    expect(rows).toHaveLength(2);
    expect(rows.map((row) => row.kind)).toEqual(["policy_set", "policy_set"]);
    expect(rows.map((row) => row.policy).sort()).toEqual(["on_scheduling", "private"]);
    expect(rows.every((row) => row.personToken === owner.subjectToken)).toBe(true);
    expect(rows.every((row) => row.provenance === "provided")).toBe(true);
    expect(rows.every((row) => row.granteeOrganizationId === null)).toBe(true);
    // Policy moves alone write no disclosure event and no notification.
    expect((await tableCounts()).disclosures).toBe(0);
    expect((await tableCounts()).notifications).toBe(0);
  });

  it("grantMaterialShare under whole-profile full appends company_granted plus one opened receipt, and NO notification", async () => {
    await grantFullVisibility(owner.id, granteeOrganizationId);
    await grantMaterialShare(t.db, {
      personId: owner.id,
      actorPersonId: owner.id,
      materialId,
      granteeOrganizationId,
    });
    const consents = await t.db.select().from(materialConsentRecords);
    expect(consents).toHaveLength(1);
    expect(consents[0]).toMatchObject({
      kind: "company_granted",
      materialId,
      granteeOrganizationId,
      personToken: owner.subjectToken,
      policy: null,
    });
    const disclosures = await t.db.select().from(disclosureEvents);
    expect(disclosures).toHaveLength(1);
    expect(disclosures[0]).toMatchObject({
      personToken: owner.subjectToken,
      granteeOrganizationId,
      materialId,
      materialAction: "opened",
    });
    expect((await tableCounts()).notifications).toBe(0);
  });

  it("loosening the policy AFTER a pair reached its milestone writes nothing and opens nothing (non-retroactive)", async () => {
    // The pair reaches `match` while the material is still private …
    await grantFullVisibility(owner.id, organizationId);
    await openCandidacyForTest(t.db, { personId: owner.id, jobId });
    await reachMutualForTest(t.db, { personId: owner.id, jobId });
    expect((await tableCounts()).disclosures).toBe(0);
    // … then the candidate loosens: the setter appends its ONE policy_set
    // row and nothing else — no grant, no receipt, no notification. The
    // already-reached pair stays closed (ADR-0163's request grammar is its
    // door); only the NEXT fire point or an explicit share opens.
    const before = await tableCounts();
    await setMaterialDisclosurePolicy(t.db, {
      personId: owner.id,
      actorPersonId: owner.id,
      materialId,
      policy: "on_match",
    });
    const after = await tableCounts();
    expect(after.consents).toBe(before.consents + 1);
    expect(after.disclosures).toBe(before.disclosures);
    expect(after.notifications).toBe(before.notifications);
    expect(
      (await t.db.select().from(materialConsentRecords)).map((row) => row.kind).sort(),
    ).toEqual(["policy_set"]);
    expect(
      await listDisclosedMaterialsForOrganization(t.db, context(), {
        personId: owner.id,
        level: "full",
      }),
    ).toEqual([]);
  });

  it("a grant made BELOW whole-profile full gets its deferred opened receipt at the fire point under full", async () => {
    // The explicit share lands while the pair is below full: the consent
    // event appends, the receipt defers (access has not begun).
    await grantMaterialShare(t.db, {
      personId: owner.id,
      actorPersonId: owner.id,
      materialId,
      granteeOrganizationId: organizationId,
    });
    expect((await tableCounts()).disclosures).toBe(0);
    // The mutual reach writes the whole-profile full grant itself (ADR-0200)
    // and fires the match milestone: the standing grant's access begins here,
    // so the seam receipts it — without duplicating the granted row.
    await openCandidacyForTest(t.db, { personId: owner.id, jobId });
    await reachMutualForTest(t.db, { personId: owner.id, jobId });
    const opened = (await t.db.select().from(disclosureEvents)).filter(
      (row) => row.materialAction === "opened",
    );
    expect(opened).toHaveLength(1);
    expect(opened[0]).toMatchObject({ materialId, granteeOrganizationId: organizationId });
    const granted = (await t.db.select().from(materialConsentRecords)).filter(
      (row) => row.kind === "company_granted",
    );
    expect(granted).toHaveLength(1);
    expect(granted[0]?.grantTrigger).toBeNull();
  });

  it("narrowing to private closes nothing recorded open — withdrawMaterialShare is the closing verb", async () => {
    await grantFullVisibility(owner.id, organizationId);
    await setMaterialDisclosurePolicy(t.db, {
      personId: owner.id,
      actorPersonId: owner.id,
      materialId,
      policy: "on_match",
    });
    await openCandidacyForTest(t.db, { personId: owner.id, jobId });
    await reachMutualForTest(t.db, { personId: owner.id, jobId });
    expect(
      (
        await listDisclosedMaterialsForOrganization(t.db, context(), {
          personId: owner.id,
          level: "full",
        })
      ).map((row) => row.id),
    ).toEqual([materialId]);
    // Narrowing is settings-only: the recorded opening stands.
    await setMaterialDisclosurePolicy(t.db, {
      personId: owner.id,
      actorPersonId: owner.id,
      materialId,
      policy: "private",
    });
    expect(
      (
        await listDisclosedMaterialsForOrganization(t.db, context(), {
          personId: owner.id,
          level: "full",
        })
      ).map((row) => row.id),
    ).toEqual([materialId]);
    // The person's own withdrawal is the ONE closing verb.
    await withdrawMaterialShare(t.db, {
      personId: owner.id,
      actorPersonId: owner.id,
      materialId,
      granteeOrganizationId: organizationId,
    });
    expect(
      await listDisclosedMaterialsForOrganization(t.db, context(), {
        personId: owner.id,
        level: "full",
      }),
    ).toEqual([]);
  });

  it("withdrawMaterialShare appends company_withdrawn without a disclosure row", async () => {
    await withdrawMaterialShare(t.db, {
      personId: owner.id,
      actorPersonId: owner.id,
      materialId,
      granteeOrganizationId,
    });
    const consents = await t.db.select().from(materialConsentRecords);
    expect(consents).toHaveLength(1);
    expect(consents[0]).toMatchObject({ kind: "company_withdrawn", granteeOrganizationId });
    expect((await tableCounts()).disclosures).toBe(0);
  });
});

describe("resolveMaterialMilestone (monotone closure over the real writers)", () => {
  it("resolves none for an untouched pair and for a nonexistent person", async () => {
    expect(await resolveMaterialMilestone(t.db, context(), owner.id)).toBe("none");
    expect(await resolveMaterialMilestone(t.db, context(), crypto.randomUUID())).toBe("none");
    expect(await resolveMaterialMilestone(t.db, context(), "not-a-uuid")).toBe("none");
  });

  it("reaches match on a mutual_interest outcome row", async () => {
    await t.db.insert(matchOutcomes).values({
      provenance: "observed",
      occurredAt: new Date(),
      organizationId,
      personToken: owner.subjectToken,
      jobId,
      kind: "mutual_interest",
    });
    expect(await resolveMaterialMilestone(t.db, context(), owner.id)).toBe("match");
  });

  it("reaches match on ANY candidacy and keeps it after a withdrawal", async () => {
    const { candidacy } = await openCandidacyForTest(t.db, { personId: owner.id, jobId });
    expect(await resolveMaterialMilestone(t.db, context(), owner.id)).toBe("match");
    await transitionCandidacy(t.db, staffRecordViewer(context()), {
      candidacyId: candidacy.id,
      to: "withdrawn",
    });
    expect(await resolveMaterialMilestone(t.db, context(), owner.id)).toBe("match");
  });

  it("reaches scheduling on a candidacy-parent proposal and keeps it after cancellation", async () => {
    const { candidacy } = await openCandidacyForTest(t.db, { personId: owner.id, jobId });
    await transitionCandidacy(t.db, staffRecordViewer(context()), {
      candidacyId: candidacy.id,
      to: "interviewing",
    });
    const slot = await proposeInterviewSlot(t.db, context(), {
      candidacyId: candidacy.id,
      startsAt: daysFromNow(3),
    });
    expect(await resolveMaterialMilestone(t.db, context(), owner.id)).toBe("scheduling");
    await cancelInterviewSlot(t.db, context(), { slotId: slot.id });
    expect(await resolveMaterialMilestone(t.db, context(), owner.id)).toBe("scheduling");
  });

  it("reaches interview_passed on a passed employer verdict (candidacy lineage)", async () => {
    const { candidacy } = await openCandidacyForTest(t.db, { personId: owner.id, jobId });
    await transitionCandidacy(t.db, staffRecordViewer(context()), {
      candidacyId: candidacy.id,
      to: "interviewing",
    });
    const slot = await seedInterviewSlotForTest(t.db, context(), {
      candidacyId: candidacy.id,
      startsAt: daysFromNow(-1),
    });
    await confirmInterviewSlot(t.db, context(), { slotId: slot.id });
    await recordInterviewVerdict(t.db, context(), { slotId: slot.id, verdict: "passed" });
    expect(await resolveMaterialMilestone(t.db, context(), owner.id)).toBe("interview_passed");
  });

  it("reads the slot rows under the pair's candidacies themselves — a directly seeded row reaches scheduling, its passed verdict interview_passed, with the candidacy left at applied", async () => {
    const { candidacy } = await openCandidacyForTest(t.db, { personId: owner.id, jobId });
    const seeded = first(
      await t.db
        .insert(interviewSlots)
        .values({
          organizationId,
          candidacyId: candidacy.id,
          startsAt: daysFromNow(-1),
          status: "confirmed",
        })
        .returning(),
    );
    expect(await resolveMaterialMilestone(t.db, context(), owner.id)).toBe("scheduling");
    await t.db
      .update(interviewSlots)
      .set({ employerVerdict: "passed", employerVerdictAt: new Date() })
      .where(sql`${interviewSlots.id} = ${seeded.id}`);
    expect(await resolveMaterialMilestone(t.db, context(), owner.id)).toBe("interview_passed");
  });

  it("reaches interview_passed on a forward jump straight to offered, and keeps it after a decline", async () => {
    const { candidacy } = await openCandidacyForTest(t.db, { personId: owner.id, jobId });
    await transitionCandidacy(t.db, staffRecordViewer(context()), {
      candidacyId: candidacy.id,
      to: "offered",
    });
    expect(await resolveMaterialMilestone(t.db, context(), owner.id)).toBe("interview_passed");
    await transitionCandidacy(t.db, staffRecordViewer(context()), {
      candidacyId: candidacy.id,
      to: "declined",
    });
    expect(await resolveMaterialMilestone(t.db, context(), owner.id)).toBe("interview_passed");
  });

  it("stays scoped to the asking organization", async () => {
    await openCandidacyForTest(t.db, { personId: owner.id, jobId });
    await reachMutualForTest(t.db, { personId: owner.id, jobId });
    expect(
      await resolveMaterialMilestone(t.db, { organizationId: granteeOrganizationId }, owner.id),
    ).toBe("none");
  });
});

describe("recordMaterialAutoOpens through the milestone writers (R4)", () => {
  async function setPolicy(policy: Parameters<typeof setMaterialDisclosurePolicy>[1]["policy"]) {
    await setMaterialDisclosurePolicy(t.db, {
      personId: owner.id,
      actorPersonId: owner.id,
      materialId,
      policy,
    });
  }

  async function openedRows() {
    return (await t.db.select().from(disclosureEvents)).filter(
      (row) => row.materialAction === "opened",
    );
  }

  async function openNotifications() {
    return (await t.db.select().from(notificationDeliveries)).filter(
      (row) => row.kind === "material_disclosure_opened" && row.channel === "in_app",
    );
  }

  it("ignores a URL even when legacy policy history would otherwise auto-open it", async () => {
    const urlId = await seedUrlImport(owner.id);
    await t.db.insert(materialConsentRecords).values({
      provenance: "provided",
      occurredAt: new Date(),
      personToken: owner.subjectToken,
      materialId: urlId,
      kind: "policy_set",
      policy: "on_match",
    });
    await grantFullVisibility(owner.id, organizationId);
    await openCandidacyForTest(t.db, { personId: owner.id, jobId });
    await reachMutualForTest(t.db, { personId: owner.id, jobId });
    expect(await openedRows()).toHaveLength(0);
    expect(await openNotifications()).toHaveLength(0);
  });

  it("the mutual reach (match) writes the company_granted row (trigger mutual_interest) + opened receipt and notifies once, in the writer's tx", async () => {
    await grantFullVisibility(owner.id, organizationId);
    await setPolicy("on_match");
    await openCandidacyForTest(t.db, { personId: owner.id, jobId });
    await reachMutualForTest(t.db, { personId: owner.id, jobId });
    const opened = await openedRows();
    expect(opened).toHaveLength(1);
    expect(opened[0]).toMatchObject({
      materialId,
      granteeOrganizationId: organizationId,
      personToken: owner.subjectToken,
    });
    // The fire point records the opening in the fold itself: ONE
    // company_granted row, stamped with the reach that fired it.
    const granted = (await t.db.select().from(materialConsentRecords)).filter(
      (row) => row.kind === "company_granted",
    );
    expect(granted).toHaveLength(1);
    expect(granted[0]).toMatchObject({
      materialId,
      granteeOrganizationId: organizationId,
      personToken: owner.subjectToken,
      grantTrigger: "mutual_interest",
    });
    const notified = await openNotifications();
    expect(notified).toHaveLength(1);
    expect(notified[0]).toMatchObject({
      recipientToken: owner.subjectToken,
      addressedTo: "candidate",
      subjectKind: "organization",
      subjectRef: organizationId,
    });
  });

  it("the mutual transition (match) opens too — one notification per pair event, not per material", async () => {
    await grantFullVisibility(owner.id, organizationId);
    await setPolicy("on_match");
    const secondMaterial = await seedMaterial(owner.id);
    await setMaterialDisclosurePolicy(t.db, {
      personId: owner.id,
      actorPersonId: owner.id,
      materialId: secondMaterial,
      policy: "on_match",
    });
    await recordInterest(t.db, context(), {
      actorToken: owner.subjectToken,
      direction: "person_to_job",
      kind: "interested",
      personToken: owner.subjectToken,
      jobId,
    });
    expect(await openedRows()).toHaveLength(0);
    await recordInterest(t.db, context(), {
      actorToken: crypto.randomUUID(),
      direction: "job_to_person",
      kind: "offered",
      personToken: owner.subjectToken,
      jobId,
    });
    expect((await openedRows()).map((row) => row.materialId).sort()).toEqual(
      [materialId, secondMaterial].sort(),
    );
    expect(await openNotifications()).toHaveLength(1);
  });

  it("proposeInterviewSlot (scheduling) opens an on_scheduling material; a second proposal is idempotent", async () => {
    await grantFullVisibility(owner.id, organizationId);
    await setPolicy("on_scheduling");
    const { candidacy } = await openCandidacyForTest(t.db, { personId: owner.id, jobId });
    expect(await openedRows()).toHaveLength(0);
    await transitionCandidacy(t.db, staffRecordViewer(context()), {
      candidacyId: candidacy.id,
      to: "interviewing",
    });
    await proposeInterviewSlot(t.db, context(), {
      candidacyId: candidacy.id,
      startsAt: daysFromNow(3),
    });
    expect(await openedRows()).toHaveLength(1);
    expect(await openNotifications()).toHaveLength(1);
    await proposeInterviewSlot(t.db, context(), {
      candidacyId: candidacy.id,
      startsAt: daysFromNow(4),
    });
    expect(await openedRows()).toHaveLength(1);
    expect(await openNotifications()).toHaveLength(1);
    // Idempotence lives in the share axis: the re-fired reach finds the
    // granted row and writes no second one.
    const granted = (await t.db.select().from(materialConsentRecords)).filter(
      (row) => row.kind === "company_granted",
    );
    expect(granted).toHaveLength(1);
    expect(granted[0]?.grantTrigger).toBe("scheduling");
  });

  it("proposeConversationInterviewSlot (scheduling, room-proposed) opens through the same seam", async () => {
    await grantFullVisibility(owner.id, organizationId);
    await setPolicy("on_scheduling");
    // A resolvable employer counterpart lets the mutual transition open the
    // pair's scout thread (ADR-0142) — the engagement the room-proposed writer probes.
    const employer = await seedPerson("Saburo Assignee");
    await recordInterest(t.db, context(), {
      actorToken: owner.subjectToken,
      direction: "person_to_job",
      kind: "interested",
      personToken: owner.subjectToken,
      jobId,
    });
    await recordInterest(t.db, context(), {
      actorToken: employer.subjectToken,
      direction: "job_to_person",
      kind: "offered",
      personToken: owner.subjectToken,
      jobId,
    });
    expect(await openedRows()).toHaveLength(0);
    await proposeConversationInterviewSlot(t.db, context(), {
      personId: owner.id,
      topic: { kind: "job", jobId },
      startsAt: daysFromNow(3),
    });
    expect(await openedRows()).toHaveLength(1);
    expect(await openNotifications()).toHaveLength(1);
  });

  it("recordInterviewVerdict passed (interview_passed) opens an on_interview_passed material", async () => {
    await grantFullVisibility(owner.id, organizationId);
    await setPolicy("on_interview_passed");
    const { candidacy } = await openCandidacyForTest(t.db, { personId: owner.id, jobId });
    await transitionCandidacy(t.db, staffRecordViewer(context()), {
      candidacyId: candidacy.id,
      to: "interviewing",
    });
    const slot = await seedInterviewSlotForTest(t.db, context(), {
      candidacyId: candidacy.id,
      startsAt: daysFromNow(-1),
    });
    await confirmInterviewSlot(t.db, context(), { slotId: slot.id });
    expect(await openedRows()).toHaveLength(0);
    await recordInterviewVerdict(t.db, context(), { slotId: slot.id, verdict: "passed" });
    expect(await openedRows()).toHaveLength(1);
    expect(await openNotifications()).toHaveLength(1);
  });

  it("a forward jump to offered (interview_passed) opens lower-milestone policies monotonically", async () => {
    await grantFullVisibility(owner.id, organizationId);
    await setPolicy("on_scheduling");
    const { candidacy } = await openCandidacyForTest(t.db, { personId: owner.id, jobId });
    expect(await openedRows()).toHaveLength(0);
    await transitionCandidacy(t.db, staffRecordViewer(context()), {
      candidacyId: candidacy.id,
      to: "offered",
    });
    const opened = await openedRows();
    expect(opened).toHaveLength(1);
    expect(opened[0]?.materialId).toBe(materialId);
    expect(await openNotifications()).toHaveLength(1);
  });

  it("a pair BELOW whole-profile full opens nothing and notifies nobody at a milestone (spec R3 floor)", async () => {
    // The identity arm's own policy decides the level (ADR-0200): a person
    // whose identity policy defers past `match` stays below full at the
    // match fire point, and the material arm must then write NOTHING —
    // neither a granted row nor a receipt — whatever the material policy
    // says (the milestone alone must never surface identity-granularity
    // materials).
    await setDisclosurePolicy(t.db, {
      personId: owner.id,
      actorPersonId: owner.id,
      subject: "identity",
      policy: "on_interview_passed",
    });
    await setPolicy("on_match");
    await recordInterest(t.db, context(), {
      actorToken: owner.subjectToken,
      direction: "person_to_job",
      kind: "interested",
      personToken: owner.subjectToken,
      jobId,
    });
    await recordInterest(t.db, context(), {
      actorToken: crypto.randomUUID(),
      direction: "job_to_person",
      kind: "offered",
      personToken: owner.subjectToken,
      jobId,
    });
    expect(await openedRows()).toHaveLength(0);
    expect(await openNotifications()).toHaveLength(0);
    expect(
      (await t.db.select().from(materialConsentRecords)).filter(
        (row) => row.kind === "company_granted",
      ),
    ).toHaveLength(0);
  });

  it("never opens a private or not-yet-reached policy, and 0 opens publish nothing", async () => {
    await setPolicy("on_interview_passed");
    const privateMaterial = await seedMaterial(owner.id);
    await openCandidacyForTest(t.db, { personId: owner.id, jobId });
    await reachMutualForTest(t.db, { personId: owner.id, jobId });
    expect(await openedRows()).toHaveLength(0);
    expect(await openNotifications()).toHaveLength(0);
    expect(privateMaterial).toBeTruthy();
  });

  it("a standing withdrawal blocks the auto-open (the human rejection wins)", async () => {
    await setPolicy("on_match");
    await withdrawMaterialShare(t.db, {
      personId: owner.id,
      actorPersonId: owner.id,
      materialId,
      granteeOrganizationId: organizationId,
    });
    await openCandidacyForTest(t.db, { personId: owner.id, jobId });
    await reachMutualForTest(t.db, { personId: owner.id, jobId });
    expect(await openedRows()).toHaveLength(0);
    expect(await openNotifications()).toHaveLength(0);
    expect(
      (await t.db.select().from(materialConsentRecords)).filter(
        (row) => row.kind === "company_granted",
      ),
    ).toHaveLength(0);
  });
});

describe("materials when the person shows interest again after withdrawing", () => {
  const MINUTE = 60_000;
  const start = () => new Date(Date.now() - 40 * 24 * 60 * MINUTE);

  async function withdrawFrom(since: Date) {
    await endSelection(
      t.db,
      { side: "candidate", personId: owner.id },
      {
        seat: { kind: "job", jobId, personId: owner.id },
        occurredAt: new Date(since.getTime() + 10 * MINUTE),
      },
    );
  }
  const showInterest = () =>
    recordInterest(t.db, context(), {
      actorToken: owner.subjectToken,
      direction: "person_to_job",
      kind: "interested",
      personToken: owner.subjectToken,
      jobId,
    });
  const sharing = async () =>
    (
      await listDisclosedMaterialsForOrganization(t.db, context(), {
        personId: owner.id,
        level: "full",
      })
    ).map((material) => material.id);

  beforeEach(async () => {
    await grantFullVisibility(owner.id, organizationId);
    await setMaterialDisclosurePolicy(t.db, {
      personId: owner.id,
      actorPersonId: owner.id,
      materialId,
      policy: "on_match",
    });
  });

  it("opens what the 14 days had closed", async () => {
    const since = start();
    await reachMutualForTest(t.db, { personId: owner.id, jobId, occurredAt: since });
    await withdrawFrom(since);
    await sweepEndedSharing(t.db);
    expect(await resolveMaterialMilestone(t.db, context(), owner.id)).toBe("none");
    expect(await sharing()).toEqual([]);
    expect((await showInterest()).renewed).toBe(true);
    expect(await resolveMaterialMilestone(t.db, context(), owner.id)).toBe("match");
    expect(await sharing()).toEqual([materialId]);
  });

  it("keeps a material that the person closed by hand closed", async () => {
    const since = start();
    await reachMutualForTest(t.db, { personId: owner.id, jobId, occurredAt: since });
    await withdrawFrom(since);
    await withdrawMaterialShare(t.db, {
      personId: owner.id,
      actorPersonId: owner.id,
      materialId,
      granteeOrganizationId: organizationId,
    });
    await sweepEndedSharing(t.db);
    expect((await showInterest()).renewed).toBe(true);
    expect(await sharing()).toEqual([]);
  });
});

describe("the organization's stage for the name and for contact details, on the milestone seam", () => {
  type Stage = "match" | "scheduling" | "interview_passed";

  beforeEach(async () => {
    // The sign-in email doubles as the contact email; no number is registered.
    await t.db.update(persons).set({ email: "taro@example.com" }).where(eq(persons.id, owner.id));
  });

  async function setStages(stages: {
    nameRequestStage?: Stage | null;
    contactRequestStage?: "match" | "scheduling" | null;
  }): Promise<void> {
    await t.db.update(organizations).set(stages).where(eq(organizations.id, organizationId));
  }

  async function keepClosed(...subjects: Array<"identity" | "email" | "phone">): Promise<void> {
    for (const subject of subjects) {
      await setDisclosurePolicy(t.db, {
        personId: owner.id,
        actorPersonId: owner.id,
        subject,
        policy: "private",
      });
    }
  }

  async function stageRequests() {
    return (await t.db.select().from(materialRequests))
      .filter((row) => row.origin === "company_stage")
      .map((row) => ({ kind: row.kind, status: row.status, jobId: row.jobId }))
      .sort((a, b) => a.kind.localeCompare(b.kind));
  }

  async function receivedNotifications() {
    return (await t.db.select().from(notificationDeliveries)).filter(
      (row) => row.kind === "material_request_received" && row.channel === "in_app",
    );
  }

  async function reachScheduling(candidacyId: string, days: number): Promise<void> {
    await proposeInterviewSlot(t.db, context(), { candidacyId, startsAt: daysFromNow(days) });
  }

  it("files one open request per item at its stage, with one notification each, and a second reach files nothing", async () => {
    await setStages({ nameRequestStage: "scheduling", contactRequestStage: "match" });
    await keepClosed("identity", "email", "phone");
    const { candidacy } = await openCandidacyForTest(t.db, { personId: owner.id, jobId });
    await reachMutualForTest(t.db, { personId: owner.id, jobId });
    // Match: contact details are asked, the name is not yet.
    expect(await stageRequests()).toEqual([
      { kind: "email", status: "open", jobId },
      { kind: "phone", status: "open", jobId },
    ]);
    expect(await receivedNotifications()).toHaveLength(2);
    await transitionCandidacy(t.db, staffRecordViewer(context()), {
      candidacyId: candidacy.id,
      to: "interviewing",
    });
    await reachScheduling(candidacy.id, 3);
    expect(await stageRequests()).toEqual([
      { kind: "email", status: "open", jobId },
      { kind: "identity", status: "open", jobId },
      { kind: "phone", status: "open", jobId },
    ]);
    const received = await receivedNotifications();
    expect(received).toHaveLength(3);
    expect(received.every((row) => row.recipientToken === owner.subjectToken)).toBe(true);
    // The same stage again: nothing new.
    await reachScheduling(candidacy.id, 4);
    expect(await stageRequests()).toHaveLength(3);
    expect(await receivedNotifications()).toHaveLength(3);
    // The rows carry no stage, no note and no requester.
    expect(
      (await t.db.select().from(materialRequests)).map((row) => [
        row.origin,
        row.stage,
        row.note,
        row.requestedByPersonId,
        row.detail,
      ]),
    ).toEqual(Array.from({ length: 3 }, () => ["company_stage", null, null, null, null]));
    // The setting only asked: no name and no contact channel opened.
    expect(await t.db.select().from(consentRecords)).toEqual([]);
    expect(await t.db.select().from(contactShareRecords)).toEqual([]);
  });

  it("catches up on a jump past the stage, and at the offered stage the name is asked once, by the offer's own request", async () => {
    await setStages({ nameRequestStage: "match", contactRequestStage: "match" });
    await keepClosed("identity", "email");
    const { candidacy } = await openCandidacyForTest(t.db, { personId: owner.id, jobId });
    expect(await stageRequests()).toEqual([]);
    await transitionCandidacy(t.db, staffRecordViewer(context()), {
      candidacyId: candidacy.id,
      to: "offered",
    });
    // The jump catches the contact channels up. The name keeps the request
    // of the offered stage, which says that acceptance needs it.
    expect(
      (await t.db.select().from(materialRequests))
        .map((row) => [row.origin, row.kind, row.status])
        .sort((a, b) => String(a[1]).localeCompare(String(b[1]))),
    ).toEqual([
      ["company_stage", "email", "open"],
      ["offer", "identity", "open"],
      ["company_stage", "phone", "open"],
    ]);
    expect(await receivedNotifications()).toHaveLength(3);
  });

  it("asks for the name at a passed interview when that is the stage, and the offered stage then adds no second request", async () => {
    await setStages({ nameRequestStage: "interview_passed" });
    await keepClosed("identity");
    const { candidacy } = await openCandidacyForTest(t.db, { personId: owner.id, jobId });
    await reachMutualForTest(t.db, { personId: owner.id, jobId });
    await transitionCandidacy(t.db, staffRecordViewer(context()), {
      candidacyId: candidacy.id,
      to: "interviewing",
    });
    const slot = await seedInterviewSlotForTest(t.db, context(), {
      candidacyId: candidacy.id,
      startsAt: new Date(Date.now() - 60 * 60 * 1000),
    });
    await confirmInterviewSlot(t.db, context(), { slotId: slot.id });
    const nameRequests = async () =>
      (await t.db.select().from(materialRequests))
        .filter((row) => row.kind === "identity")
        .map((row) => [row.origin, row.status]);
    expect(await nameRequests()).toEqual([]);
    await recordInterviewVerdict(t.db, context(), { slotId: slot.id, verdict: "passed" });
    expect(await nameRequests()).toEqual([["company_stage", "open"]]);
    // The request stands open on the seat, so the offered stage files none of its own.
    await transitionCandidacy(t.db, staffRecordViewer(context()), {
      candidacyId: candidacy.id,
      to: "offered",
    });
    expect(await nameRequests()).toEqual([["company_stage", "open"]]);
  });

  it("files nothing for an item that the person's own setting opened at the same reach", async () => {
    await setStages({ nameRequestStage: "match", contactRequestStage: "scheduling" });
    // The defaults: the name opens at the match, a registered channel once scheduling starts.
    const { candidacy } = await openCandidacyForTest(t.db, { personId: owner.id, jobId });
    await reachMutualForTest(t.db, { personId: owner.id, jobId });
    expect(await stageRequests()).toEqual([]);
    await transitionCandidacy(t.db, staffRecordViewer(context()), {
      candidacyId: candidacy.id,
      to: "interviewing",
    });
    await reachScheduling(candidacy.id, 3);
    // The email address opened by the person's setting. No phone number is
    // registered, so its record is closed and the request is filed.
    expect(await stageRequests()).toEqual([{ kind: "phone", status: "open", jobId }]);
    expect(await receivedNotifications()).toHaveLength(1);
  });

  it("files nothing while the organization has set no stage, whatever another organization set", async () => {
    await t.db
      .update(organizations)
      .set({ nameRequestStage: "match", contactRequestStage: "match" })
      .where(eq(organizations.id, granteeOrganizationId));
    await keepClosed("identity", "email", "phone");
    const { candidacy } = await openCandidacyForTest(t.db, { personId: owner.id, jobId });
    await reachMutualForTest(t.db, { personId: owner.id, jobId });
    await transitionCandidacy(t.db, staffRecordViewer(context()), {
      candidacyId: candidacy.id,
      to: "interviewing",
    });
    await reachScheduling(candidacy.id, 3);
    expect(await t.db.select().from(materialRequests)).toEqual([]);
  });
});

describe("continuity of prior material openings", () => {
  async function seedOpenedReceipt(orgId: string): Promise<void> {
    await t.db.insert(disclosureEvents).values({
      provenance: "observed",
      occurredAt: new Date("2026-08-01T00:00:00Z"),
      personToken: owner.subjectToken,
      granteeOrganizationId: orgId,
      materialId,
      materialAction: "opened",
    });
  }

  async function seedGrant() {
    await t.db.insert(materialConsentRecords).values({
      personToken: owner.subjectToken,
      materialId,
      granteeOrganizationId: organizationId,
      provenance: "observed",
      occurredAt: new Date("2026-08-01T00:00:00Z"),
      kind: "company_granted",
    });
  }
  it("keeps the prior grant open and a withdrawn axis closed", async () => {
    // The old release already materialized the grant.
    await seedOpenedReceipt(organizationId);
    await seedGrant();
    // … while the other org's axis carries a standing withdrawal (its old
    // receipt predates the withdrawal).
    await seedOpenedReceipt(granteeOrganizationId);
    await withdrawMaterialShare(t.db, {
      personId: owner.id,
      actorPersonId: owner.id,
      materialId,
      granteeOrganizationId,
    });
    await repeatUpgrade(t);
    const granted = (await t.db.select().from(materialConsentRecords)).filter(
      (row) => row.kind === "company_granted",
    );
    expect(granted).toHaveLength(1);
    expect(granted[0]).toMatchObject({
      personToken: owner.subjectToken,
      materialId,
      granteeOrganizationId: organizationId,
      grantTrigger: null,
    });
    expect(granted[0]?.occurredAt).toEqual(new Date("2026-08-01T00:00:00Z"));
    // The derived row IS the opening: the gate now opens the empty-axis pair
    // and keeps the withdrawn one closed.
    await grantFullVisibility(owner.id, organizationId);
    expect(
      (
        await listDisclosedMaterialsForOrganization(
          t.db,
          { organizationId },
          {
            personId: owner.id,
            level: "full",
          },
        )
      ).map((row) => row.id),
    ).toEqual([materialId]);
    expect(
      await listDisclosedMaterialsForOrganization(
        t.db,
        { organizationId: granteeOrganizationId },
        {
          personId: owner.id,
          level: "full",
        },
      ),
    ).toEqual([]);
    // The command does not create another grant.
    await repeatUpgrade(t);
    expect(
      (await t.db.select().from(materialConsentRecords)).filter(
        (row) => row.kind === "company_granted",
      ),
    ).toHaveLength(1);
  });

  it("keeps an opening after a policy change until the person withdraws it", async () => {
    // Under the OLD read-time gate this pair is closed today (the receipt
    // stands but the policy was narrowed after it). The approved ruling
    // (spec question 1, ADR-0163 keeps open decisions open) is
    // that a recorded opening never closes by policy — so the derivation
    // deliberately includes this axis, and the person's own
    // `withdrawMaterialShare` is the verb that closes it.
    await seedOpenedReceipt(organizationId);
    await seedGrant();
    await setMaterialDisclosurePolicy(t.db, {
      personId: owner.id,
      actorPersonId: owner.id,
      materialId,
      policy: "private",
    });
    await repeatUpgrade(t);
    const granted = (await t.db.select().from(materialConsentRecords)).filter(
      (row) => row.kind === "company_granted",
    );
    expect(granted).toHaveLength(1);
    expect(granted[0]).toMatchObject({ materialId, granteeOrganizationId: organizationId });
    await grantFullVisibility(owner.id, organizationId);
    expect(
      (
        await listDisclosedMaterialsForOrganization(t.db, context(), {
          personId: owner.id,
          level: "full",
        })
      ).map((row) => row.id),
    ).toEqual([materialId]);
    await withdrawMaterialShare(t.db, {
      personId: owner.id,
      actorPersonId: owner.id,
      materialId,
      granteeOrganizationId: organizationId,
    });
    expect(
      await listDisclosedMaterialsForOrganization(t.db, context(), {
        personId: owner.id,
        level: "full",
      }),
    ).toEqual([]);
  });
});

describe("getMaterialPrivacySummaryForPerson (the per-material open set, name-resolved)", () => {
  it("names the open organizations per material — grant opens, withdraw closes, private stays closed", async () => {
    // Default private policy, no consent: the material row exists with an
    // empty open set — count and list are ONE shape (count === list.length).
    expect(await getMaterialPrivacySummaryForPerson(t.db, owner.id)).toEqual([
      {
        materialId,
        label: "Resume.pdf",
        policy: "private",
        openOrganizationCount: 0,
        openOrganizations: [],
      },
    ]);

    // Whole-profile full (the R3 floor) + explicit material share → the org
    // appears BY NAME, so per-organization views need no second name read.
    await grantConsent(t.db, {
      personId: owner.id,
      actorPersonId: owner.id,
      granteeOrganizationId,
      level: "full",
    });
    await grantMaterialShare(t.db, {
      personId: owner.id,
      actorPersonId: owner.id,
      materialId,
      granteeOrganizationId,
    });
    const opened = await getMaterialPrivacySummaryForPerson(t.db, owner.id);
    expect(opened?.[0]?.openOrganizations).toEqual([
      { organizationId: granteeOrganizationId, organizationName: "Disclosure Ltd." },
    ]);
    expect(opened?.[0]?.openOrganizationCount).toBe(1);

    // Withdrawing the share closes the set again.
    await withdrawMaterialShare(t.db, {
      personId: owner.id,
      actorPersonId: owner.id,
      materialId,
      granteeOrganizationId,
    });
    const closed = await getMaterialPrivacySummaryForPerson(t.db, owner.id);
    expect(closed?.[0]?.openOrganizations).toEqual([]);
    expect(closed?.[0]?.openOrganizationCount).toBe(0);
  });
});

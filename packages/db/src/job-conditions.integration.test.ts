import {
  CANDIDATE_PROFILE_VERSION,
  type JobConditionCompileResult,
  JOB_POSTING_VERSION,
} from "@matchwire/schema";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import {
  addJobConditions,
  deleteJobConditionRow,
  enabledJobConditionRules,
  type JobConditionSnapshot,
  type JobConditionsRefusedError,
  type JobConditionsStaffViewer,
  listJobConditionRows,
  restoreJobConditionRow,
  setJobConditionRowEnabled,
} from "./job-conditions";
import { setJobAssigneeOnly } from "./job-posting";
import { saveJobPeople } from "./job-staff";
import { jobConditions, jobs, organizations, orgMemberships, persons } from "./schema";
import { createTestDb, first, type TestDb, truncateAll } from "./testing/harness";

let t: TestDb;
let organizationId: string;
let otherOrganizationId: string;

const context = () => ({ organizationId });
const staff = (personId: string | null): JobConditionsStaffViewer => ({ side: "staff", personId });
const resume = { schemaVersion: CANDIDATE_PROFILE_VERSION, basics: { name: "Staff Person" } };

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
  otherOrganizationId = first(
    await t.db.insert(organizations).values({ name: "other organization" }).returning(),
  ).id;
});

async function seedMember(name: string): Promise<string> {
  const person = first(await t.db.insert(persons).values({ name, resume }).returning());
  await t.db.insert(orgMemberships).values({ organizationId, personId: person.id, role: "member" });
  return person.id;
}

/** A DRAFT job by default — conditions are writable before publication, like the posting's fields. */
async function seedJob(owner = organizationId, published = false): Promise<string> {
  return first(
    await t.db
      .insert(jobs)
      .values({
        organizationId: owner,
        title: "Founding SRE",
        posting: {
          schemaVersion: JOB_POSTING_VERSION,
          title: "Founding SRE",
          description: "Build the marketplace.",
          hiringOrganization: { name: "matchwire" },
        },
        ...(published && { publishedAt: new Date() }),
      })
      .returning(),
  ).id;
}

const SALARY_CEILING: JobConditionCompileResult = {
  classification: "auto",
  rule: {
    when: [{ field: "annualSalary", currency: "JPY", op: "gte", amount: 15_000_000 }],
  },
};
const NO_FULL_REMOTE: JobConditionCompileResult = {
  classification: "auto",
  rule: { when: [{ field: "remote", anyOf: ["full"] }] },
};
const UNSUPPORTED: JobConditionCompileResult = {
  classification: "unsupported",
  rule: null,
};

/** A fake classify seam keyed by fragment text — the LLM stays out of the database's tests. */
const classifierFor = (map: Record<string, JobConditionCompileResult | null>) =>
  vi.fn(async (text: string) => (text in map ? (map[text] ?? null) : UNSUPPORTED));

describe("addJobConditions — the compile-lane write verb on the employer side", () => {
  it("adds one sentence as one auto row with its rule, enabled, position 0", async () => {
    const jobId = await seedJob();
    const viewer = staff(await seedMember("owner"));
    const classify = classifierFor({
      "Exclude salary requests above 15 million yen a year": SALARY_CEILING,
    });
    const [row] = await addJobConditions(
      t.db,
      context(),
      viewer,
      jobId,
      "Exclude salary requests above 15 million yen a year",
      { classify },
    );
    expect(classify).toHaveBeenCalledTimes(1);
    expect(row).toMatchObject({
      organizationId,
      jobId,
      text: "Exclude salary requests above 15 million yen a year",
      position: 0,
      classification: "auto",
      enabled: true,
      rule: SALARY_CEILING.rule,
    });
  });

  it("splits on Japanese periods and appends each classified fragment in order", async () => {
    const jobId = await seedJob();
    const viewer = staff(await seedMember("owner"));
    const classify = classifierFor({
      "Salary expectations above JPY 15 million": SALARY_CEILING,
      "No fully remote roles": NO_FULL_REMOTE,
    });
    await addJobConditions(
      t.db,
      context(),
      viewer,
      jobId,
      "At least five years of Java experience",
      {
        classify,
      },
    );
    const inserted = await addJobConditions(
      t.db,
      context(),
      viewer,
      jobId,
      "Salary expectations above JPY 15 million。No fully remote roles。",
      { classify },
    );
    expect(classify).toHaveBeenCalledTimes(3);
    expect(inserted.map((row) => [row.position, row.text, row.classification])).toEqual([
      [1, "Salary expectations above JPY 15 million", "auto"],
      [2, "No fully remote roles", "auto"],
    ]);
    const rows = await listJobConditionRows(t.db, context(), viewer, jobId);
    expect(rows.map((row) => row.position)).toEqual([0, 1, 2]);
    // The engine read: auto + enabled only, no viewer.
    expect(await enabledJobConditionRules(t.db, jobId)).toEqual([
      SALARY_CEILING.rule,
      NO_FULL_REMOTE.rule,
    ]);
  });

  it("refuses over the row ceiling BEFORE any LLM call, and empty / over-length input with typed reasons", async () => {
    const jobId = await seedJob();
    const viewer = staff(await seedMember("owner"));
    for (let index = 0; index < 20; index++) {
      await t.db.insert(jobConditions).values({
        organizationId,
        jobId,
        text: `Existing condition ${index}`,
        position: index,
        classification: "unsupported",
        enabled: true,
        rule: null,
      });
    }
    const classify = classifierFor({});
    await expect(
      addJobConditions(t.db, context(), viewer, jobId, "One more entry", { classify }),
    ).rejects.toMatchObject({ name: "JobConditionsRefusedError", reason: "rows_limit" });
    await expect(
      addJobConditions(t.db, context(), viewer, jobId, " 。 ", { classify }),
    ).rejects.toMatchObject({ reason: "empty_input" });
    await expect(
      addJobConditions(t.db, context(), viewer, jobId, "a".repeat(257), { classify }),
    ).rejects.toMatchObject({ reason: "text_too_long" });
    expect(classify).not.toHaveBeenCalled();
    expect(await listJobConditionRows(t.db, context(), viewer, jobId)).toHaveLength(20);
  });

  it("refuses the WHOLE save when any fragment fails classification — no partial rows", async () => {
    const jobId = await seedJob();
    const viewer = staff(await seedMember("owner"));
    const classify = classifierFor({ "Unclassified condition": null });
    await expect(
      addJobConditions(
        t.db,
        context(),
        viewer,
        jobId,
        "Exclude people seeking fully remote work\nUnclassified condition\n",
        { classify },
      ),
    ).rejects.toMatchObject({ reason: "classification_failed" });
    expect(await listJobConditionRows(t.db, context(), viewer, jobId)).toEqual([]);
  });

  it("the protected door, twice: the lexicon refuses BEFORE the LLM, and a protected answer refuses after", async () => {
    const jobId = await seedJob();
    const viewer = staff(await seedMember("owner"));
    const classify = classifierFor({
      "No fully remote roles": NO_FULL_REMOTE,
      女性の方: { classification: "protected", rule: null },
    });
    // The age limit of 35 hits the ADR-0146 lexicon deterministically, with no writes or LLM cost.
    const lint = addJobConditions(
      t.db,
      context(),
      viewer,
      jobId,
      "No fully remote roles。35歳以下の方。",
      { classify },
    );
    await expect(lint).rejects.toMatchObject({ reason: "prohibited_criteria" });
    await lint.catch((error: JobConditionsRefusedError) => {
      expect(error.hits.map((hit) => hit.category)).toContain("age");
    });
    expect(classify).not.toHaveBeenCalled();
    // A sentence the lexicon misses but the classifier reads as protected: same refusal, still no row.
    await expect(
      addJobConditions(t.db, context(), viewer, jobId, "No fully remote roles。女性の方。", {
        classify,
      }),
    ).rejects.toMatchObject({ reason: "prohibited_criteria", hits: [] });
    expect(classify).toHaveBeenCalledTimes(2);
    expect(await listJobConditionRows(t.db, context(), viewer, jobId)).toEqual([]);
  });
});

describe("delete / restore / toggle verbs", () => {
  it("delete returns the snapshot and restore re-inserts it byte-identical without re-classifying", async () => {
    const jobId = await seedJob();
    const viewer = staff(await seedMember("owner"));
    const classify = classifierFor({ "Exclude people seeking fully remote work": NO_FULL_REMOTE });
    const [row] = await addJobConditions(
      t.db,
      context(),
      viewer,
      jobId,
      "Exclude people seeking fully remote work",
      { classify },
    );
    if (row === undefined) throw new Error("row not inserted");
    const snapshot = await deleteJobConditionRow(t.db, context(), viewer, jobId, row.id);
    expect(snapshot).toEqual({
      text: row.text,
      position: 0,
      classification: "auto",
      enabled: true,
      rule: row.rule,
    });
    expect(await listJobConditionRows(t.db, context(), viewer, jobId)).toEqual([]);
    const restored = await restoreJobConditionRow(t.db, context(), viewer, jobId, snapshot);
    expect(classify).toHaveBeenCalledTimes(1);
    expect([restored.text, restored.classification, restored.rule]).toEqual([
      row.text,
      "auto",
      row.rule,
    ]);
  });

  it("delete refuses an unknown row; restore refuses an incoherent or protected snapshot", async () => {
    const jobId = await seedJob();
    const viewer = staff(await seedMember("owner"));
    await expect(
      deleteJobConditionRow(t.db, context(), viewer, jobId, "not-a-uuid"),
    ).rejects.toMatchObject({ reason: "row_not_found" });
    const base = { text: "Broken snapshot", position: 0, enabled: true };
    await expect(
      restoreJobConditionRow(t.db, context(), viewer, jobId, {
        ...base,
        classification: "auto",
        rule: null,
      }),
    ).rejects.toMatchObject({ reason: "invalid_snapshot" });
    await expect(
      restoreJobConditionRow(t.db, context(), viewer, jobId, {
        ...base,
        classification: "protected",
        rule: null,
      }),
    ).rejects.toMatchObject({ reason: "invalid_snapshot" });
  });

  it("a stored rule that still has `kind` is listed, switched and deleted; its snapshot does not restore", async () => {
    const jobId = await seedJob();
    const viewer = staff(await seedMember("owner"));
    // An earlier release stored `kind: "reject"` beside the predicates.
    const rule = { kind: "reject", ...NO_FULL_REMOTE.rule } as JobConditionSnapshot["rule"];
    const { id } = first(
      await t.db
        .insert(jobConditions)
        .values({
          organizationId,
          jobId,
          text: "Exclude people seeking fully remote work",
          position: 0,
          classification: "auto",
          enabled: true,
          rule,
        })
        .returning(),
    );
    expect(await listJobConditionRows(t.db, context(), viewer, jobId)).toMatchObject([
      { id, rule },
    ]);
    const paused = await setJobConditionRowEnabled(t.db, context(), viewer, jobId, id, false);
    expect(paused).toMatchObject({ enabled: false, rule });
    const snapshot = await deleteJobConditionRow(t.db, context(), viewer, jobId, id);
    expect(snapshot.rule).toEqual(rule);
    await expect(
      restoreJobConditionRow(t.db, context(), viewer, jobId, snapshot),
    ).rejects.toMatchObject({ reason: "invalid_snapshot" });
    expect(await listJobConditionRows(t.db, context(), viewer, jobId)).toEqual([]);
  });

  it("restore runs the deterministic lint over the snapshot's text: a lexicon hit refuses with hits and writes nothing; a clean snapshot restores", async () => {
    const jobId = await seedJob();
    const viewer = staff(await seedMember("owner"));
    const base = { position: 0, enabled: true, rule: null };
    // A forged snapshot: lexicon text smuggled under a non-protected classification.
    const forged = restoreJobConditionRow(t.db, context(), viewer, jobId, {
      ...base,
      text: "35歳以下の方",
      classification: "unsupported",
    });
    await expect(forged).rejects.toMatchObject({ reason: "prohibited_criteria" });
    await forged.catch((error: JobConditionsRefusedError) => {
      expect(error.hits.length).toBeGreaterThan(0);
      expect(error.hits.map((hit) => hit.category)).toContain("age");
    });
    expect(await listJobConditionRows(t.db, context(), viewer, jobId)).toEqual([]);
    // The same shape with text the lexicon does not match restores as before (regression).
    const restored = await restoreJobConditionRow(t.db, context(), viewer, jobId, {
      ...base,
      text: "At least five years of professional Java experience",
      classification: "unsupported",
    });
    expect(restored).toMatchObject({
      text: "At least five years of professional Java experience",
      classification: "unsupported",
    });
    expect(await listJobConditionRows(t.db, context(), viewer, jobId)).toHaveLength(1);
  });

  it("toggles only auto rows — a non-auto row refuses not_auto_row; a paused rule leaves the engine read", async () => {
    const jobId = await seedJob();
    const viewer = staff(await seedMember("owner"));
    const classify = classifierFor({ "Exclude people seeking fully remote work": NO_FULL_REMOTE });
    await addJobConditions(
      t.db,
      context(),
      viewer,
      jobId,
      "Exclude people seeking fully remote work\nAt least five years of professional Java experience\n",
      { classify },
    );
    const [auto, unsupported] = await listJobConditionRows(t.db, context(), viewer, jobId);
    if (auto === undefined || unsupported === undefined) throw new Error("rows not inserted");
    const paused = await setJobConditionRowEnabled(t.db, context(), viewer, jobId, auto.id, false);
    expect(paused.enabled).toBe(false);
    expect(await enabledJobConditionRules(t.db, jobId)).toEqual([]);
    await setJobConditionRowEnabled(t.db, context(), viewer, jobId, auto.id, true);
    expect(await enabledJobConditionRules(t.db, jobId)).toEqual([NO_FULL_REMOTE.rule]);
    await expect(
      setJobConditionRowEnabled(t.db, context(), viewer, jobId, unsupported.id, false),
    ).rejects.toMatchObject({ reason: "not_auto_row" });
  });
});

describe("visibility — ONE job_not_found for every invisible job", () => {
  it("cross-organization, garbage id, and assignee-only-for-a-stranger all refuse identically; the assignee passes", async () => {
    const owner = await seedMember("owner");
    const stranger = await seedMember("stranger");
    const foreignJob = await seedJob(otherOrganizationId, true);
    const confidential = await seedJob(organizationId, true);
    await saveJobPeople(t.db, context(), {
      jobId: confidential.toString(),
      people: { owners: [owner], interviewers: [] },
      actorPersonId: owner,
    });
    await setJobAssigneeOnly(t.db, context(), {
      jobId: confidential,
      assigneeOnly: true,
      actorPersonId: owner,
    });
    const classify = classifierFor({ "Exclude people seeking fully remote work": NO_FULL_REMOTE });
    for (const [viewer, jobId] of [
      [staff(owner), foreignJob],
      [staff(owner), "not-a-uuid"],
      [staff(stranger), confidential],
      [staff(null), confidential],
    ] as const) {
      await expect(listJobConditionRows(t.db, context(), viewer, jobId)).rejects.toMatchObject({
        reason: "job_not_found",
      });
      await expect(
        addJobConditions(
          t.db,
          context(),
          viewer,
          jobId,
          "Exclude people seeking fully remote work",
          {
            classify,
          },
        ),
      ).rejects.toMatchObject({ reason: "job_not_found" });
      await expect(
        deleteJobConditionRow(t.db, context(), viewer, jobId, confidential),
      ).rejects.toMatchObject({ reason: "job_not_found" });
      await expect(
        setJobConditionRowEnabled(t.db, context(), viewer, jobId, confidential, false),
      ).rejects.toMatchObject({ reason: "job_not_found" });
    }
    expect(classify).not.toHaveBeenCalled();
    const [row] = await addJobConditions(
      t.db,
      context(),
      staff(owner),
      confidential,
      "Exclude people seeking fully remote work",
      { classify },
    );
    expect(row?.jobId).toBe(confidential);
    expect(await enabledJobConditionRules(t.db, "not-a-uuid")).toEqual([]);
  });
});

describe("the row contract at the database", () => {
  it("the CHECKs refuse a vocabulary escape, an over-ceiling text, and an unclassified middle state", async () => {
    const jobId = await seedJob();
    const base = {
      organizationId,
      jobId,
      position: 0,
      enabled: true,
    };
    await expect(
      t.db.insert(jobConditions).values({
        ...base,
        text: "Something",
        classification: "fit" as never,
        rule: null,
      }),
    ).rejects.toThrow();
    await expect(
      t.db.insert(jobConditions).values({
        ...base,
        text: "a".repeat(257),
        classification: "unsupported",
        rule: null,
      }),
    ).rejects.toThrow();
    await expect(
      t.db.insert(jobConditions).values({
        ...base,
        text: "Something",
        classification: "auto",
        rule: null,
      }),
    ).rejects.toThrow();
    await expect(
      t.db.insert(jobConditions).values({
        ...base,
        text: "Something",
        classification: "unsupported",
        rule: NO_FULL_REMOTE.rule,
      }),
    ).rejects.toThrow();
  });
});

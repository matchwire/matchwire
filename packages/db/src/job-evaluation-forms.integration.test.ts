import {
  EVALUATION_ASPECTS_MAX,
  type JobEvalAspect,
  CANDIDATE_PROFILE_VERSION,
  JOB_POSTING_VERSION,
} from "@matchwire/schema";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import {
  addEvaluationAspect,
  aspectsForEvaluationRequest,
  getJobEvaluationForm,
  JobEvaluationFormRefusedError,
  moveEvaluationAspect,
  removeEvaluationAspect,
  updateEvaluationAspect,
} from "./job-evaluation-forms";
import { setJobAssigneeOnly } from "./job-posting";
import { saveJobPeople } from "./job-staff";
import { jobEvaluationForms, jobs, organizations, orgMemberships, persons } from "./schema";
import { createTestDb, first, type TestDb, truncateAll } from "./testing/harness";

let t: TestDb;
let organizationId: string;
let otherOrganizationId: string;

const context = () => ({ organizationId });
const actor = { personId: null };

const text = (label: string, required = false): JobEvalAspect => ({
  type: "text",
  label,
  required,
});
const choice = (label: string, options: string[]): JobEvalAspect => ({
  type: "choice",
  label,
  required: true,
  options,
});

beforeAll(async () => {
  t = await createTestDb();
});
afterAll(async () => {
  await t.drop();
});
beforeEach(async () => {
  await truncateAll(t.db);
  organizationId = first(
    await t.db.insert(organizations).values({ name: "organization A" }).returning(),
  ).id;
  otherOrganizationId = first(
    await t.db.insert(organizations).values({ name: "organization B" }).returning(),
  ).id;
});

async function seedMember(name: string) {
  const person = first(
    await t.db
      .insert(persons)
      .values({
        name,
        // biome-ignore lint/suspicious/noExplicitAny: test fixture resume.
        resume: { schemaVersion: CANDIDATE_PROFILE_VERSION, basics: { name } } as any,
      })
      .returning(),
  );
  await t.db.insert(orgMemberships).values({ organizationId, personId: person.id, role: "member" });
  return person;
}

async function seedJob(owner = organizationId) {
  return first(
    await t.db
      .insert(jobs)
      .values({
        organizationId: owner,
        title: "Founding Engineer",
        posting: {
          schemaVersion: JOB_POSTING_VERSION,
          title: "Founding Engineer",
          description: "Build the marketplace.",
          hiringOrganization: { name: "matchwire" },
        },
      })
      .returning(),
  );
}

async function expectRefusal(promise: Promise<unknown>, reason: string): Promise<void> {
  const error = await promise.then(
    () => undefined,
    (e: unknown) => e,
  );
  expect(error).toBeInstanceOf(JobEvaluationFormRefusedError);
  expect((error as JobEvaluationFormRefusedError).reason).toBe(reason);
}

describe("getJobEvaluationForm", () => {
  it("reads the empty two-lane form for a job with no row, and refuses an invisible job the same way as a garbage id", async () => {
    const job = await seedJob();
    expect(await getJobEvaluationForm(t.db, context(), actor, job.id)).toEqual({
      doc: [],
      interview: [],
    });
    const foreign = await seedJob(otherOrganizationId);
    await expectRefusal(getJobEvaluationForm(t.db, context(), actor, foreign.id), "job_not_found");
    await expectRefusal(getJobEvaluationForm(t.db, context(), actor, "garbage"), "job_not_found");
  });
});

describe("addEvaluationAspect", () => {
  it("appends to the named lane's end, keeps the lanes separate, and allows the same label across lanes", async () => {
    const job = await seedJob();
    expect(
      await addEvaluationAspect(t.db, context(), actor, {
        jobId: job.id,
        stage: "interview",
        aspect: text(" Technical depth "),
      }),
    ).toEqual({ doc: [], interview: [text("Technical depth")] });
    expect(
      await addEvaluationAspect(t.db, context(), actor, {
        jobId: job.id,
        stage: "interview",
        aspect: choice("Depth of experience", ["Yes", "No"]),
      }),
    ).toEqual({
      doc: [],
      interview: [text("Technical depth"), choice("Depth of experience", ["Yes", "No"])],
    });
    // The doc lane may ask the interview lane's question — duplicates are per lane.
    expect(
      await addEvaluationAspect(t.db, context(), actor, {
        jobId: job.id,
        stage: "doc",
        aspect: text("Technical depth"),
      }),
    ).toEqual({
      doc: [text("Technical depth")],
      interview: [text("Technical depth"), choice("Depth of experience", ["Yes", "No"])],
    });
    expect(await t.db.select().from(jobEvaluationForms)).toHaveLength(1);
  });

  it("refuses a same-lane duplicate label (whitespace-only difference included) with no write", async () => {
    const job = await seedJob();
    await addEvaluationAspect(t.db, context(), actor, {
      jobId: job.id,
      stage: "interview",
      aspect: text("Collaboration"),
    });
    await expectRefusal(
      addEvaluationAspect(t.db, context(), actor, {
        jobId: job.id,
        stage: "interview",
        aspect: choice(" Collaboration ", ["High", "Low"]),
      }),
      "aspect_duplicate",
    );
    expect(await getJobEvaluationForm(t.db, context(), actor, job.id)).toEqual({
      doc: [],
      interview: [text("Collaboration")],
    });
  });

  it("refuses the aspect past the LANE ceiling with aspects_full while the other lane stays open", async () => {
    const job = await seedJob();
    for (let i = 0; i < EVALUATION_ASPECTS_MAX; i += 1) {
      await addEvaluationAspect(t.db, context(), actor, {
        jobId: job.id,
        stage: "interview",
        aspect: text(`Criterion ${i}`),
      });
    }
    await expectRefusal(
      addEvaluationAspect(t.db, context(), actor, {
        jobId: job.id,
        stage: "interview",
        aspect: text("Another one"),
      }),
      "aspects_full",
    );
    // The ceiling is per lane: the doc lane still accepts.
    expect(
      (
        await addEvaluationAspect(t.db, context(), actor, {
          jobId: job.id,
          stage: "doc",
          aspect: text("Screening criterion"),
        })
      ).doc,
    ).toEqual([text("Screening criterion")]);
    expect((await getJobEvaluationForm(t.db, context(), actor, job.id)).interview).toHaveLength(
      EVALUATION_ASPECTS_MAX,
    );
  });

  it("refuses a malformed aspect or stage at the contract before any read", async () => {
    const job = await seedJob();
    await expect(
      addEvaluationAspect(t.db, context(), actor, {
        jobId: job.id,
        stage: "interview",
        aspect: text("   "),
      }),
    ).rejects.toThrow();
    await expect(
      addEvaluationAspect(t.db, context(), actor, {
        jobId: job.id,
        stage: "interview",
        aspect: text("a".repeat(61)),
      }),
    ).rejects.toThrow();
    await expect(
      addEvaluationAspect(t.db, context(), actor, {
        jobId: job.id,
        stage: "interview",
        // The contract, not the choke, refuses an options-bearing text aspect.
        aspect: { type: "text", label: "Criterion", required: false, options: ["x", "y"] } as never,
      }),
    ).rejects.toThrow();
    await expect(
      addEvaluationAspect(t.db, context(), actor, {
        jobId: job.id,
        stage: "screening" as never,
        aspect: text("Criterion"),
      }),
    ).rejects.toThrow();
    expect(await t.db.select().from(jobEvaluationForms)).toHaveLength(0);
  });
});

describe("updateEvaluationAspect", () => {
  it("replaces the addressed row (own label reusable), refuses an out-of-range index and a collision with another row", async () => {
    const job = await seedJob();
    await addEvaluationAspect(t.db, context(), actor, {
      jobId: job.id,
      stage: "interview",
      aspect: text("Orientation"),
    });
    await addEvaluationAspect(t.db, context(), actor, {
      jobId: job.id,
      stage: "interview",
      aspect: text("Collaboration"),
    });
    // Same label, new shape: retyping the addressed row is no collision.
    expect(
      await updateEvaluationAspect(t.db, context(), actor, {
        jobId: job.id,
        stage: "interview",
        index: 0,
        aspect: choice("Orientation", ["Offense", "Defense"]),
      }),
    ).toEqual({
      doc: [],
      interview: [choice("Orientation", ["Offense", "Defense"]), text("Collaboration")],
    });
    await expectRefusal(
      updateEvaluationAspect(t.db, context(), actor, {
        jobId: job.id,
        stage: "interview",
        index: 1,
        aspect: text("Orientation"),
      }),
      "aspect_duplicate",
    );
    await expectRefusal(
      updateEvaluationAspect(t.db, context(), actor, {
        jobId: job.id,
        stage: "interview",
        index: 2,
        aspect: text("New criterion"),
      }),
      "aspect_not_found",
    );
    await expectRefusal(
      updateEvaluationAspect(t.db, context(), actor, {
        jobId: job.id,
        stage: "doc",
        index: 0,
        aspect: text("New criterion"),
      }),
      "aspect_not_found",
    );
    expect(await getJobEvaluationForm(t.db, context(), actor, job.id)).toEqual({
      doc: [],
      interview: [choice("Orientation", ["Offense", "Defense"]), text("Collaboration")],
    });
  });
});

describe("removeEvaluationAspect", () => {
  it("removes by lane index, refuses out-of-range and non-integer indexes with no write", async () => {
    const job = await seedJob();
    await addEvaluationAspect(t.db, context(), actor, {
      jobId: job.id,
      stage: "interview",
      aspect: text("Orientation"),
    });
    await addEvaluationAspect(t.db, context(), actor, {
      jobId: job.id,
      stage: "interview",
      aspect: text("Collaboration"),
    });
    expect(
      await removeEvaluationAspect(t.db, context(), actor, {
        jobId: job.id,
        stage: "interview",
        index: 0,
      }),
    ).toEqual({ doc: [], interview: [text("Collaboration")] });
    await expectRefusal(
      removeEvaluationAspect(t.db, context(), actor, {
        jobId: job.id,
        stage: "interview",
        index: 1,
      }),
      "aspect_not_found",
    );
    await expectRefusal(
      removeEvaluationAspect(t.db, context(), actor, {
        jobId: job.id,
        stage: "interview",
        index: -1,
      }),
      "aspect_not_found",
    );
    await expectRefusal(
      removeEvaluationAspect(t.db, context(), actor, {
        jobId: job.id,
        stage: "interview",
        index: 0.5,
      }),
      "aspect_not_found",
    );
    expect(await getJobEvaluationForm(t.db, context(), actor, job.id)).toEqual({
      doc: [],
      interview: [text("Collaboration")],
    });
  });
});

describe("moveEvaluationAspect and the request seam (AC3)", () => {
  it("reorders within the lane, and aspectsForEvaluationRequest tracks the named lane's aspects in the same order", async () => {
    const job = await seedJob();
    for (const label of ["One", "Two", "Three"]) {
      await addEvaluationAspect(t.db, context(), actor, {
        jobId: job.id,
        stage: "interview",
        aspect: text(label),
      });
    }
    await addEvaluationAspect(t.db, context(), actor, {
      jobId: job.id,
      stage: "doc",
      aspect: text("Screening criterion"),
    });
    const labels = async (stage: "doc" | "interview") =>
      (await aspectsForEvaluationRequest(t.db, context(), job.id, stage)).map(
        (aspect) => aspect.label,
      );
    expect(await labels("interview")).toEqual(["One", "Two", "Three"]);
    const moved = await moveEvaluationAspect(t.db, context(), actor, {
      jobId: job.id,
      stage: "interview",
      from: 2,
      to: 0,
    });
    expect(moved.interview.map((aspect) => aspect.label)).toEqual(["Three", "One", "Two"]);
    expect(
      (await getJobEvaluationForm(t.db, context(), actor, job.id)).interview.map(
        (aspect) => aspect.label,
      ),
    ).toEqual(["Three", "One", "Two"]);
    // The seam reads ONE lane: the doc lane never leaks into the interview
    // lane's index space, and the order is the lane's array order.
    expect(await labels("interview")).toEqual(["Three", "One", "Two"]);
    expect(await labels("doc")).toEqual(["Screening criterion"]);
    await expectRefusal(
      moveEvaluationAspect(t.db, context(), actor, {
        jobId: job.id,
        stage: "interview",
        from: 0,
        to: 3,
      }),
      "aspect_not_found",
    );
    await expectRefusal(
      moveEvaluationAspect(t.db, context(), actor, {
        jobId: job.id,
        stage: "interview",
        from: 3,
        to: 0,
      }),
      "aspect_not_found",
    );
    expect(await labels("interview")).toEqual(["Three", "One", "Two"]);
  });

  it("returns [] for a garbage id and an absent row (the empty form)", async () => {
    const job = await seedJob();
    expect(await aspectsForEvaluationRequest(t.db, context(), "garbage", "interview")).toEqual([]);
    expect(await aspectsForEvaluationRequest(t.db, context(), job.id, "doc")).toEqual([]);
    expect(await aspectsForEvaluationRequest(t.db, context(), job.id, "interview")).toEqual([]);
  });
});

describe("visibility (ADR-0149)", () => {
  it("refuses another organization's job and an assignee-only job for a stranger as ONE job_not_found on every verb", async () => {
    const foreign = await seedJob(otherOrganizationId);
    await expectRefusal(
      addEvaluationAspect(t.db, context(), actor, {
        jobId: foreign.id,
        stage: "interview",
        aspect: text("Criterion"),
      }),
      "job_not_found",
    );
    await expectRefusal(
      updateEvaluationAspect(t.db, context(), actor, {
        jobId: foreign.id,
        stage: "interview",
        index: 0,
        aspect: text("Criterion"),
      }),
      "job_not_found",
    );
    await expectRefusal(
      removeEvaluationAspect(t.db, context(), actor, {
        jobId: foreign.id,
        stage: "interview",
        index: 0,
      }),
      "job_not_found",
    );
    await expectRefusal(
      moveEvaluationAspect(t.db, context(), actor, {
        jobId: foreign.id,
        stage: "interview",
        from: 0,
        to: 0,
      }),
      "job_not_found",
    );
    const owner = await seedMember("Owner");
    const stranger = await seedMember("Stranger");
    const confidential = await seedJob();
    await saveJobPeople(t.db, context(), {
      jobId: confidential.id,
      actorPersonId: owner.id,
      people: { owners: [owner.id], interviewers: [] },
    });
    await setJobAssigneeOnly(t.db, context(), {
      jobId: confidential.id,
      assigneeOnly: true,
      actorPersonId: owner.id,
    });
    await expectRefusal(
      addEvaluationAspect(
        t.db,
        context(),
        { personId: stranger.id },
        { jobId: confidential.id, stage: "interview", aspect: text("Criterion") },
      ),
      "job_not_found",
    );
    expect(
      await addEvaluationAspect(
        t.db,
        context(),
        { personId: owner.id },
        { jobId: confidential.id, stage: "interview", aspect: text("Criterion") },
      ),
    ).toEqual({ doc: [], interview: [text("Criterion")] });
    expect(await t.db.select().from(jobEvaluationForms)).toHaveLength(1);
  });
});

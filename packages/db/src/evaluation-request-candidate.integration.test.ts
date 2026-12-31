import { CANDIDATE_PROFILE_VERSION, JOB_POSTING_VERSION } from "@matchwire/schema";
import { eq } from "drizzle-orm";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { grantConsent } from "./consent";
import {
  type EvaluationResumeAskInput,
  fileEvaluationResumeRequest,
  readEvaluationRequestCandidate,
} from "./evaluation-request-candidate";
import { cancelEvaluationRequest, requestEvaluation } from "./evaluation-requests";
import { setJobAssigneeOnly } from "./job-posting";
import { saveJobPeople } from "./job-staff";
import { grantMaterialShare, withdrawMaterialShare } from "./material-disclosure";
import {
  declineMaterialRequest,
  fileMaterialRequest,
  fulfillMaterialRequestByGrant,
} from "./material-requests";
import { createImportSources } from "./profile-import-sources";
import {
  candidacies,
  jobs,
  materialRequests,
  notificationDeliveries,
  organizations,
  orgMemberships,
  persons,
  requisitions,
} from "./schema";
import { createTestDb, first, surfaceForTest, type TestDb, truncateAll } from "./testing/harness";

/**
 * The résumé ask from an evaluation request (ADR-0149, ADR-0163): one rule
 * answers the read and the write. Every scene reads the answer, sends the
 * ask, and counts what was written.
 */

let t: TestDb;
let organizationId: string;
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
    await t.db.insert(organizations).values({ name: "Hiring Company" }).returning(),
  ).id;
});

async function seedPerson(name: string) {
  return first(
    await t.db
      .insert(persons)
      .values({
        name,
        // biome-ignore lint/suspicious/noExplicitAny: test fixture resume.
        resume: { schemaVersion: CANDIDATE_PROFILE_VERSION, basics: { name } } as any,
      })
      .returning(),
  );
}

async function seedMember(role: "admin" | "member" | "evaluator", name: string) {
  const person = await seedPerson(name);
  await t.db.insert(orgMemberships).values({ organizationId, personId: person.id, role });
  return person;
}

interface World {
  jobId: string;
  requestId: string;
  candidateId: string;
  /** The job's one assignee, who filed the request. */
  requester: string;
  /** The evaluator the request names — the evaluator role, on no job's staff. */
  evaluator: string;
  admin: string;
}

/** A job, a candidate with a selection record on it, and one evaluation request. */
async function seedWorld(options: { confined: boolean; related?: boolean }): Promise<World> {
  const requester = await seedMember("member", "Requester");
  const evaluator = await seedMember("evaluator", "Reviewer");
  const admin = await seedMember("admin", "Administrator");
  const candidate = await seedPerson("Candidate");
  const job = first(
    await t.db
      .insert(jobs)
      .values({
        organizationId,
        title: "SRE Lead",
        posting: {
          schemaVersion: JOB_POSTING_VERSION,
          title: "SRE Lead",
          description: "Reliability design.",
          hiringOrganization: { name: "Hiring Company" },
        },
      })
      .returning(),
  );
  if (options.related !== false) {
    const requisition = first(
      await t.db.insert(requisitions).values({ organizationId, jobId: job.id }).returning(),
    );
    await t.db.insert(candidacies).values({
      organizationId,
      requisitionId: requisition.id,
      personId: candidate.id,
      state: "applied",
      appliedAt: new Date(),
      stateChangedAt: new Date(),
    });
  }
  if (options.confined) {
    await saveJobPeople(t.db, context(), {
      jobId: job.id,
      actorPersonId: requester.id,
      people: { owners: [requester.id], interviewers: [] },
    });
    await setJobAssigneeOnly(t.db, context(), {
      jobId: job.id,
      assigneeOnly: true,
      actorPersonId: requester.id,
    });
  }
  await surfaceForTest(t.db, { organizationId, personId: candidate.id, jobId: job.id });
  const { request } = await requestEvaluation(
    t.db,
    context(),
    { personId: requester.id },
    {
      jobId: job.id,
      requesterPersonId: requester.id,
      evaluatorPersonId: evaluator.id,
      personIds: [candidate.id],
    },
  );
  return {
    jobId: job.id,
    requestId: request.id,
    candidateId: candidate.id,
    requester: requester.id,
    evaluator: evaluator.id,
    admin: admin.id,
  };
}

/** One pasted material on the candidate's shelf, opened to the organization that reads the candidate in full. */
async function openMaterial(world: World): Promise<void> {
  await grantConsent(t.db, {
    personId: world.candidateId,
    actorPersonId: world.candidateId,
    granteeOrganizationId: organizationId,
    level: "full",
  });
  const [material] = await createImportSources(t.db, {
    personId: world.candidateId,
    thumbnails: false,
    sources: [
      { kind: "pasted_text", ref: "", label: "Work history", content: "Work history text." },
    ],
  });
  if (material === undefined) throw new Error("no material was shelved");
  await grantMaterialShare(t.db, {
    personId: world.candidateId,
    actorPersonId: world.candidateId,
    materialId: material.id,
    granteeOrganizationId: organizationId,
  });
}

/** The requester's own ask through the seam — the hiring team's hand. */
async function teamAsk(world: World): Promise<string> {
  const filed = await fileMaterialRequest(
    t.db,
    context(),
    { jobId: world.jobId, personId: world.candidateId, kind: "resume" },
    world.requester,
  );
  return filed.request.id;
}

const inputOf = (world: World, viewer: string): EvaluationResumeAskInput => ({
  requestId: world.requestId,
  personId: world.candidateId,
  viewerPersonId: viewer,
  jobViewer: { side: "staff", personId: viewer },
});

async function written() {
  const deliveries = await t.db.select().from(notificationDeliveries);
  return {
    asks: (await t.db.select().from(materialRequests)).length,
    told: deliveries.filter((row) => row.kind.startsWith("material_request_")).length,
  };
}

interface Scene {
  name: string;
  confined: boolean;
  related?: boolean;
  /** Prepares the scene and names the viewer. */
  arrange: (world: World) => Promise<string>;
  ask: "available" | "not_you" | "not_now";
  refused: string | null;
}

const SCENES: Scene[] = [
  {
    name: "a job the whole staff sees: the evaluator asks",
    confined: false,
    arrange: async (world) => world.evaluator,
    ask: "available",
    refused: null,
  },
  {
    name: "a job kept to its assignees: the evaluator the request names asks",
    confined: true,
    arrange: async (world) => world.evaluator,
    ask: "available",
    refused: null,
  },
  {
    name: "a job kept to its assignees: its assignee, the requester, asks",
    confined: true,
    arrange: async (world) => world.requester,
    ask: "available",
    refused: null,
  },
  {
    name: "a job kept to its assignees: an admin who only reads the request does not",
    confined: true,
    arrange: async (world) => world.admin,
    ask: "not_you",
    refused: "not_you",
  },
  {
    name: "a job kept to its assignees: the evaluator of a canceled request does not",
    confined: true,
    arrange: async (world) => {
      await cancelEvaluationRequest(t.db, context(), {
        requestId: world.requestId,
        actorPersonId: world.requester,
      });
      return world.evaluator;
    },
    ask: "not_you",
    refused: "not_you",
  },
  {
    name: "a job kept to its assignees: once the requester has left its staff, the admin is not told the requester can ask",
    confined: true,
    arrange: async (world) => {
      const successor = await seedMember("member", "Successor");
      await saveJobPeople(t.db, context(), {
        jobId: world.jobId,
        actorPersonId: world.requester,
        people: { owners: [successor.id], interviewers: [] },
      });
      return world.admin;
    },
    ask: "not_now",
    refused: "not_you",
  },
  {
    name: "an ask is waiting",
    confined: false,
    arrange: async (world) => {
      await teamAsk(world);
      return world.evaluator;
    },
    ask: "not_now",
    refused: "already_open",
  },
  {
    name: "the candidate declined",
    confined: false,
    arrange: async (world) => {
      await declineMaterialRequest(t.db, {
        requestId: await teamAsk(world),
        actorPersonId: world.candidateId,
      });
      return world.evaluator;
    },
    ask: "not_now",
    refused: "already_resolved",
  },
  {
    name: "the candidate shared, then closed the record again",
    confined: false,
    arrange: async (world) => {
      const requestId = await teamAsk(world);
      const [material] = await createImportSources(t.db, {
        personId: world.candidateId,
        thumbnails: false,
        sources: [{ kind: "pasted_text", ref: "", label: "Work history", content: "Body." }],
      });
      if (material === undefined) throw new Error("no material was shelved");
      await fulfillMaterialRequestByGrant(t.db, {
        requestId,
        actorPersonId: world.candidateId,
        sourceId: material.id,
      });
      await withdrawMaterialShare(t.db, {
        personId: world.candidateId,
        actorPersonId: world.candidateId,
        materialId: material.id,
        granteeOrganizationId: organizationId,
      });
      return world.evaluator;
    },
    ask: "not_now",
    refused: "already_resolved",
  },
  {
    name: "the candidate shared, and the record is still open",
    confined: false,
    arrange: async (world) => {
      await openMaterial(world);
      // Over an open record the seam answers the ask at once.
      await teamAsk(world);
      return world.evaluator;
    },
    ask: "not_now",
    refused: "already_shared",
  },
  {
    name: "the candidate's record already opens a material",
    confined: false,
    arrange: async (world) => {
      await openMaterial(world);
      return world.evaluator;
    },
    ask: "not_now",
    refused: "already_shared",
  },
  {
    name: "the candidate holds no selection record on the job",
    confined: false,
    related: false,
    arrange: async (world) => world.evaluator,
    ask: "not_now",
    refused: "no_relationship",
  },
];

describe("the résumé ask from an evaluation request", () => {
  it.each(SCENES)("$name", async (scene) => {
    const world = await seedWorld({ confined: scene.confined, related: scene.related });
    const viewer = await scene.arrange(world);
    const before = await written();

    const read = await readEvaluationRequestCandidate(t.db, context(), {
      ...inputOf(world, viewer),
      surface: "test",
    });
    if (read === null || "viewerGone" in read) throw new Error("the entrance refused the viewer");
    expect(read.resumeAsk).toBe(scene.ask);

    const sent = await fileEvaluationResumeRequest(t.db, context(), inputOf(world, viewer));
    if (scene.refused === null) {
      expect(sent).toMatchObject({
        filed: { autoAnswered: false, request: { requestedByPersonId: viewer, status: "open" } },
      });
      // One row, and the candidate is told once.
      expect(await written()).toEqual({ asks: before.asks + 1, told: before.told + 1 });
    } else {
      expect(sent).toEqual({ refused: scene.refused });
      expect(await written()).toEqual(before);
    }
  });

  it("a key bound to nobody reads the job as nobody: it asks for the evaluator it names, and is not told the requester can ask when it names the requester", async () => {
    const world = await seedWorld({ confined: true });
    const askAs = async (viewer: string) => {
      const read = await readEvaluationRequestCandidate(t.db, context(), {
        ...inputOf(world, viewer),
        jobViewer: { side: "staff", personId: null },
        surface: "test",
      });
      if (read === null || "viewerGone" in read) throw new Error("the entrance refused the viewer");
      return read.resumeAsk;
    };
    expect(await askAs(world.evaluator)).toBe("available");
    expect(await askAs(world.requester)).toBe("not_now");
  });

  it("on a job kept to its assignees, the candidate's answer reaches the evaluator who asked, and nobody else", async () => {
    const world = await seedWorld({ confined: true });
    const sent = await fileEvaluationResumeRequest(
      t.db,
      context(),
      inputOf(world, world.evaluator),
    );
    if (sent === null || "refused" in sent) throw new Error("the ask was not filed");
    await declineMaterialRequest(t.db, {
      requestId: sent.filed.request.id,
      actorPersonId: world.candidateId,
    });
    const [evaluator] = await t.db
      .select({ token: persons.subjectToken })
      .from(persons)
      .where(eq(persons.id, world.evaluator));
    const resolved = (await t.db.select().from(notificationDeliveries)).filter(
      (row) => row.kind === "material_request_resolved",
    );
    expect(new Set(resolved.map((row) => row.recipientToken))).toEqual(new Set([evaluator?.token]));
  });
});

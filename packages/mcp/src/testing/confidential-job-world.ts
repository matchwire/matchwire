import {
  addOrgMember,
  answerAgreement,
  answerProposal,
  createCandidateProfile,
  createJobPosting,
  createOrganization,
  type Database,
  MATCH_ROUND_SURFACE,
  persons,
  postMessage,
  proposeConversationInterviewSlot,
  proposeJobs,
  publishJobPosting,
  recordAgreement,
  recordInterest,
  recordShownImpressions,
  removeOrgMember,
  requestEvaluation,
  saveJobPeople,
  setJobAssigneeOnly,
  threadParticipants,
  threads,
} from "@matchwire/db";
import { first, futureSlotStart, seedEngineExposure } from "@matchwire/db/testing";
import {
  CANDIDATE_PROFILE_VERSION,
  type CandidateProfile,
  JOB_POSTING_VERSION,
  type JobPosting,
  POST_MESSAGE_INPUT_VERSION,
} from "@matchwire/schema";
import { Client } from "@modelcontextprotocol/client";
import { InMemoryTransport, McpServer } from "@modelcontextprotocol/server";
import { and, eq } from "drizzle-orm";
import { type AnyToolDefinition, registerProductTool, type ToolContext } from "../tool";

/**
 * One organization with an `assignee_only` job in mid-selection (ADR-0149):
 * a published job whose only assignee is {@link ConfidentialJobWorld.assignee},
 * a mutual pair with an open chat, the pair's selection record and one
 * proposed slot on it — plus an ordinary published job for contrast. The
 * other two staff members hold no assignment: a `member` and an `admin`.
 */
export interface ConfidentialJobWorld {
  organizationId: string;
  assignee: StaffSeat;
  colleague: StaffSeat;
  admin: StaffSeat;
  /** An `evaluator` member: invited to evaluate the candidate on the confidential job. */
  evaluator: StaffSeat;
  candidate: { personId: string; personToken: string };
  /** A second person, interested in the confidential job and not yet answered. */
  suitor: { personId: string; personToken: string };
  confidential: {
    jobId: string;
    title: string;
    threadId: string;
    candidacyId: string;
    slotId: string;
    /** The assignee's evaluation request to {@link ConfidentialJobWorld.evaluator}. */
    evaluationRequestId: string;
  };
  ordinary: { jobId: string; title: string };
}

interface StaffSeat {
  personId: string;
  personToken: string;
}

export const CONFIDENTIAL_JOB_TITLE = "Confidential Platform Lead";
const ORDINARY_JOB_TITLE = "Ordinary Backend Engineer";

const resumeOf = (name: string): CandidateProfile => ({
  schemaVersion: CANDIDATE_PROFILE_VERSION,
  basics: { name, summary: "Eight years in SRE." },
  skills: [{ name: "TypeScript", provenance: "provided" }],
  work: [{ name: "Acme", position: "Engineer", provenance: "provided" }],
  mobility: "open_to_move",
  openToWork: true,
});

/** A posting with every statutory publish item present. */
export const publishablePosting = (title: string): JobPosting => ({
  schemaVersion: JOB_POSTING_VERSION,
  title,
  description: "Help build the AI-native talent marketplace.",
  hiringOrganization: { name: "matchwire" },
  jobLocation: "JP-13",
  baseSalary: { currency: "JPY", min: 8_000_000, max: 14_000_000, unit: "YEAR" },
  laborConditions: {
    placeOfWork: "Head office, 1-1-1 Marunouchi, Chiyoda, Tokyo",
    placeOfWorkChangeScope: "Company-designated offices",
    workScopeChange: "Duties assigned by the company",
    contractPeriod: { type: "indefinite" },
    probation: { exists: true, detail: "Three months with unchanged terms" },
    workingHours: { start: "09:00", end: "18:00", breakMinutes: 60, overtime: true },
    socialInsurance: ["health_insurance", "employees_pension"],
    smokingPolicy: { measures: "no_smoking_indoors" },
  },
});

/** A fixture address no other row holds. */
const fixtureEmail = () => `${crypto.randomUUID()}@example.test`;

async function seatOf(db: Database, personId: string): Promise<StaffSeat> {
  const person = first(await db.select().from(persons).where(eq(persons.id, personId)));
  return { personId, personToken: person.subjectToken };
}

async function seedStaff(
  db: Database,
  organizationId: string,
  name: string,
  role: "member" | "evaluator",
): Promise<StaffSeat> {
  const { personId } = await addOrgMember(
    db,
    { organizationId },
    { email: fixtureEmail(), name, role },
  );
  return await seatOf(db, personId);
}

async function seedPublishedJob(
  db: Database,
  organizationId: string,
  title: string,
): Promise<string> {
  const { jobId } = await createJobPosting(
    db,
    { organizationId },
    { posting: publishablePosting(title) },
  );
  await publishJobPosting(
    db,
    { organizationId },
    { side: "staff", personId: null },
    { jobId, expectedVersion: 1 },
  );
  return jobId;
}

export async function seedConfidentialJobWorld(db: Database): Promise<ConfidentialJobWorld> {
  // The founder is the organization's admin; nobody assigns them to the job.
  const founded = await createOrganization(db, {
    name: "confidential job organization",
    founderName: "Saburo Admin",
    email: fixtureEmail(),
    passwordHash: "fixture-never-signs-in",
  });
  const { organizationId } = founded;
  const context = { organizationId };
  const admin = await seatOf(db, founded.personId);
  const assignee = await seedStaff(db, organizationId, "Ichiro Assignee", "member");
  const colleague = await seedStaff(db, organizationId, "Jiro Colleague", "member");
  const evaluator = await seedStaff(db, organizationId, "Shiro Review", "evaluator");
  const { personId: candidateId, personToken: candidateToken } = await seedPerson(
    db,
    "Hana Candidate",
  );

  const ordinaryJobId = await seedPublishedJob(db, organizationId, ORDINARY_JOB_TITLE);
  const jobId = await seedPublishedJob(db, organizationId, CONFIDENTIAL_JOB_TITLE);
  await saveJobPeople(db, context, {
    jobId,
    actorPersonId: null,
    people: { owners: [assignee.personId], interviewers: [] },
  });

  // The job was once drawn as a match for the candidate: the row that the company's report counts.
  await recordShownImpressions(db, null, {
    viewerToken: candidateToken,
    itemKind: "job",
    surface: MATCH_ROUND_SURFACE,
    rankerVersion: "test-ranker",
    refs: [jobId],
  });

  // Both sides interested: the pair folds mutual, which opens its chat.
  await seedEngineExposure(db, context, { personToken: candidateToken, jobId });
  await recordInterest(db, context, {
    actorToken: assignee.personToken,
    direction: "job_to_person",
    kind: "offered",
    personToken: candidateToken,
    jobId,
    occurredAt: new Date(Date.now() - 120_000),
  });
  await recordInterest(db, context, {
    actorToken: candidateToken,
    direction: "person_to_job",
    kind: "interested",
    personToken: candidateToken,
    jobId,
    occurredAt: new Date(Date.now() - 60_000),
  });
  const thread = first(
    await db
      .select({ id: threads.id })
      .from(threads)
      .where(and(eq(threads.organizationId, organizationId), eq(threads.subjectRef, jobId))),
  );

  // The first proposal on the mutual pair opens the selection record.
  const slot = await proposeConversationInterviewSlot(db, context, {
    topic: { kind: "job", jobId },
    personId: candidateId,
    startsAt: futureSlotStart(20),
  });
  if (slot.candidacyId === null) throw new Error("the proposed slot hangs off no candidacy");

  const { personId: suitorId, personToken: suitorToken } = await seedPerson(db, "Goro Aspiring");
  await recordInterest(db, context, {
    actorToken: suitorToken,
    direction: "person_to_job",
    kind: "interested",
    personToken: suitorToken,
    jobId,
    occurredAt: new Date(Date.now() - 30_000),
  });

  const { request } = await requestEvaluation(
    db,
    context,
    { personId: assignee.personId },
    {
      jobId,
      requesterPersonId: assignee.personId,
      evaluatorPersonId: evaluator.personId,
      personIds: [candidateId],
    },
  );

  await setJobAssigneeOnly(db, context, {
    jobId,
    actorPersonId: assignee.personId,
    assigneeOnly: true,
  });

  return {
    organizationId,
    assignee,
    colleague,
    admin,
    evaluator,
    candidate: { personId: candidateId, personToken: candidateToken },
    suitor: { personId: suitorId, personToken: suitorToken },
    confidential: {
      jobId,
      title: CONFIDENTIAL_JOB_TITLE,
      threadId: thread.id,
      candidacyId: slot.candidacyId,
      slotId: slot.id,
      evaluationRequestId: request.id,
    },
    ordinary: { jobId: ordinaryJobId, title: ORDINARY_JOB_TITLE },
  };
}

async function seedPerson(db: Database, name: string) {
  const { personId } = await createCandidateProfile(db, { resume: resumeOf(name) });
  const { personToken } = await seatOf(db, personId);
  return { personId, personToken };
}

/** Both sides interested, the person last and now: the pair folds mutual, and their one chat takes the job as its topic. */
async function becomeMutual(
  db: Database,
  world: ConfidentialJobWorld,
  personToken: string,
  jobId: string,
): Promise<void> {
  const context = { organizationId: world.organizationId };
  await seedEngineExposure(db, context, { personToken, jobId });
  await recordInterest(db, context, {
    actorToken: world.assignee.personToken,
    direction: "job_to_person",
    kind: "offered",
    personToken,
    jobId,
    occurredAt: new Date(Date.now() - 1_000),
    // The offer's premise is read as the assignee, who sees both of the world's jobs.
    viewer: { side: "staff", personId: world.assignee.personId },
  });
  await recordInterest(db, context, {
    actorToken: personToken,
    direction: "person_to_job",
    kind: "interested",
    personToken,
    jobId,
    occurredAt: new Date(),
  });
}

/** The one chat the organization holds with the person. */
async function chatOf(db: Database, world: ConfidentialJobWorld, personId: string) {
  return first(
    await db
      .select({ id: threads.id })
      .from(threads)
      .innerJoin(threadParticipants, eq(threadParticipants.threadId, threads.id))
      .where(
        and(
          eq(threads.organizationId, world.organizationId),
          eq(threadParticipants.personId, personId),
          eq(threadParticipants.role, "candidate"),
        ),
      ),
  );
}

/** How one more pair's chat comes to be, beside the world's own. */
export interface ChatPlan {
  /** The chat's first topic: one of the world's two jobs, or terms proposed before any chat. */
  opensOn: "confidential" | "ordinary" | "terms";
  /** Terms are agreed in the chat while that job is its topic, and one slot is proposed on their seat. */
  agrees?: boolean;
  /** The pair then becomes mutual on the world's other job, which the chat takes as its topic. */
  turnsTo?: "confidential" | "ordinary";
}

export interface SeededChat {
  person: { personId: string; personToken: string };
  threadId: string;
  /** The agreed terms, their seat's selection record and its proposed slot. */
  agreed: { agreementId: string; candidacyId: string; slotId: string } | null;
  /** A line only this chat holds, written by the person in each period of its topic. */
  lines: { opened: string; turned: string | null };
}

/**
 * Another person and the organization's one chat with them, grown the way
 * the product grows it: mutual interest opens it on a job (or an answered
 * proposal of terms opens it on those terms), the job's staff records the
 * agreed terms and the person proceeds, and mutual interest on a second job
 * turns its topic. The confidential job's assignee records in its chat; the
 * admin records where everyone reads.
 */
export async function seedChat(
  db: Database,
  world: ConfidentialJobWorld,
  plan: ChatPlan,
): Promise<SeededChat> {
  const context = { organizationId: world.organizationId };
  const jobOf = (which: "confidential" | "ordinary") => world[which].jobId;
  const person = await seedPerson(db, `Conversation ${crypto.randomUUID().slice(0, 8)}`);
  const line = async (threadId: string) => {
    const body = `line ${crypto.randomUUID()}`;
    // A later line, and a later topic, is later on the clock that orders the chat.
    await new Promise((resolve) => setTimeout(resolve, 5));
    await postMessage(
      db,
      {
        schemaVersion: POST_MESSAGE_INPUT_VERSION,
        threadId,
        senderPersonId: person.personId,
        body,
      },
      "candidate",
    );
    await new Promise((resolve) => setTimeout(resolve, 5));
    return body;
  };

  let agreementId: string | null = null;
  if (plan.opensOn === "terms") {
    // The premise of a proposal: the person was shown one of the company's jobs.
    await seedEngineExposure(db, context, {
      personToken: person.personToken,
      jobId: world.ordinary.jobId,
    });
    const proposed = await proposeJobs(db, context, {
      actorToken: world.admin.personToken,
      personToken: person.personToken,
      jobIds: [],
      terms: true,
    });
    if (proposed.terms === null) throw new Error("the proposal recorded no terms");
    ({ agreementId } = proposed.terms);
    await answerProposal(db, {
      personToken: person.personToken,
      organizationId: world.organizationId,
      agreementId,
      answer: "interested",
    });
  } else {
    await becomeMutual(db, world, person.personToken, jobOf(plan.opensOn));
  }
  const { id: threadId } = await chatOf(db, world, person.personId);
  const opened = await line(threadId);

  if (plan.agrees === true && plan.opensOn !== "terms") {
    const recorder = plan.opensOn === "confidential" ? world.assignee : world.admin;
    ({ agreementId } = await recordAgreement(db, context, {
      actorPersonId: recorder.personId,
      threadId,
    }));
    await answerAgreement(db, {
      personToken: person.personToken,
      agreementId,
      answer: "proceed",
    });
  }
  let agreed: SeededChat["agreed"] = null;
  if (agreementId !== null) {
    const slot = await proposeConversationInterviewSlot(db, context, {
      topic: { kind: "agreement", agreementId },
      personId: person.personId,
      startsAt: futureSlotStart(30),
    });
    if (slot.candidacyId === null) throw new Error("the proposed slot hangs off no candidacy");
    agreed = { agreementId, candidacyId: slot.candidacyId, slotId: slot.id };
  }

  let turned: string | null = null;
  if (plan.turnsTo !== undefined) {
    await becomeMutual(db, world, person.personToken, jobOf(plan.turnsTo));
    turned = await line(threadId);
  }
  return { person, threadId, agreed, lines: { opened, turned } };
}

/** The last assignee leaves the organization: the admin's recovery window opens (the escheat arm). */
export async function vacateConfidentialJob(
  db: Database,
  world: ConfidentialJobWorld,
): Promise<void> {
  await removeOrgMember(
    db,
    { organizationId: world.organizationId },
    { personId: world.assignee.personId },
  );
}

/**
 * A full-scope employer credential of the world's organization: bound to one
 * staff member, or — `null` — a service key bound to nobody.
 */
export function staffToolContext(
  db: Database,
  world: ConfidentialJobWorld,
  seat: StaffSeat | null,
): ToolContext {
  return {
    db,
    viewer: {
      organizationId: world.organizationId,
      viewerToken: seat?.personToken ?? crypto.randomUUID(),
    },
    credential: { scopes: ["*"], personId: seat?.personId ?? null, realm: "employer" },
  };
}

export interface ToolCallResult {
  isError?: boolean;
  content: { type: string; text: string }[];
  structuredContent?: Record<string, unknown>;
}

/** An in-process MCP client over `tools`, registered exactly as the server registers them. */
export async function connectTools(tools: readonly AnyToolDefinition[], ctx: ToolContext) {
  const server = new McpServer({ name: "test", version: "0.0.0" });
  for (const tool of tools) registerProductTool(server, tool, ctx);
  const client = new Client({ name: "test-client", version: "0.0.0" });
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  await Promise.all([server.connect(serverTransport), client.connect(clientTransport)]);
  return {
    client,
    async call(name: string, args: Record<string, unknown>): Promise<ToolCallResult> {
      return (await client.callTool({ name, arguments: args })) as ToolCallResult;
    },
    async close() {
      await client.close();
      await server.close();
    },
  };
}

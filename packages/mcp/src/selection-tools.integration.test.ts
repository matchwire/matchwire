import {
  candidacies,
  candidacyTransitions,
  createCandidateProfile,
  createJobPosting,
  findOpenThreadForPair,
  type InterviewSlot,
  matchOutcomes,
  organizations,
  orgMemberships,
  persons,
  proposeConversationInterviewSlot,
  publishJobPosting,
  recordInterest,
  respondToInterviewSlot,
  staffRecordViewer,
  transitionCandidacy,
  unpublishJobPosting,
} from "@matchwire/db";
import {
  createTestDb,
  first,
  futureSlotStart,
  seedEngineExposure,
  type TestDb,
  truncateAll,
} from "@matchwire/db/testing";
import {
  CANDIDATE_PROFILE_VERSION,
  type CandidateProfile,
  type JobContact,
  type ViewerContext,
} from "@matchwire/schema";
import type { Client } from "@modelcontextprotocol/client";
import { eq } from "drizzle-orm";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { z } from "zod";
import { getSelectionTool, listSelectionsTool, withdrawFromSelectionTool } from "./selection-tools";
import {
  connectTools,
  publishablePosting,
  type ToolCallResult,
} from "./testing/confidential-job-world";
import { expectInvalidCursorRefusal, expectPagedWalk } from "./testing/page-walk";
import { refusalResult } from "./testing/tool-refusal";
import type { ToolContext } from "./tool";
import { OTHER_PARTY_TEXT_RULE } from "./other-party-text";

/**
 * One step run right after the tool's own check has read the record, before
 * its write: the record a concurrent writer removes in between. Set per test,
 * run once, and empty otherwise, so every other call reads straight through.
 */
const afterTheCheck = vi.hoisted(() => ({ run: null as (() => Promise<void>) | null }));

vi.mock("@matchwire/db", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@matchwire/db")>();
  return {
    ...actual,
    getCandidacyForPerson: async (...args: Parameters<typeof actual.getCandidacyForPerson>) => {
      const found = await actual.getCandidacyForPerson(...args);
      const step = afterTheCheck.run;
      afterTheCheck.run = null;
      await step?.();
      return found;
    },
  };
});

/**
 * The credential's scope and persona binding govern `withdraw_from_selection`.
 * The reads return the candidate's own data. These tools cannot start selection.
 * The fixtures establish mutual interest, open a conversation and have the
 * employer propose the first interview slot (`docs/product-canon.md` §3).
 */

const NO_SUCH_SELECTION = "no such person or selection record";

const candidateResume = (overrides: Partial<CandidateProfile> = {}): CandidateProfile => ({
  schemaVersion: CANDIDATE_PROFILE_VERSION,
  basics: { name: "Hana Smith", summary: "Eight years in SRE." },
  skills: [{ name: "TypeScript", provenance: "provided" }],
  // Work experience satisfies the readiness check.
  work: [{ name: "Acme", position: "Engineer", provenance: "provided" }],
  openToWork: true,
  ...overrides,
});

const employerResume = (): CandidateProfile => ({
  schemaVersion: CANDIDATE_PROFILE_VERSION,
  basics: { name: "Taro Recruiter", summary: "Recruiter." },
});

const ALL_TOOLS = [withdrawFromSelectionTool, listSelectionsTool, getSelectionTool];

let t: TestDb;
let viewer: ViewerContext;
let organizationId: string;
let candidateId: string;
let candidateToken: string;
let employerId: string;
let employerToken: string;
let jobId: string;

beforeAll(async () => {
  t = await createTestDb();
});

afterAll(async () => {
  await t.drop();
});

beforeEach(async () => {
  afterTheCheck.run = null;
  await truncateAll(t.db);
  organizationId = first(
    await t.db.insert(organizations).values({ name: "selection organization" }).returning(),
  ).id;
  viewer = { organizationId, viewerToken: crypto.randomUUID() };
  ({ personId: candidateId } = await createCandidateProfile(t.db, {
    resume: candidateResume(),
  }));
  candidateToken = first(
    await t.db.select().from(persons).where(eq(persons.id, candidateId)),
  ).subjectToken;
  ({ personId: employerId } = await createCandidateProfile(t.db, {
    resume: employerResume(),
  }));
  employerToken = first(
    await t.db.select().from(persons).where(eq(persons.id, employerId)),
  ).subjectToken;
  // Staff tools verify the acting person's membership in the organization.
  await t.db
    .insert(orgMemberships)
    .values({ organizationId, personId: employerId, role: "member" });
  ({ jobId } = await createJobPosting(t.db, viewer, {
    posting: publishablePosting("Founding Engineer"),
  }));
  await publishJobPosting(
    t.db,
    viewer,
    { side: "staff", personId: null },
    { jobId, expectedVersion: 1 },
  );
});

function candidateContext(personId: string = candidateId): ToolContext {
  return {
    db: t.db,
    viewer,
    // The candidate face: the withdraw is the person's own.
    credential: { scopes: ["*"], personId, realm: "candidate" },
  };
}

async function connectedClient(ctx: ToolContext = candidateContext()) {
  return await connectTools(ALL_TOOLS, ctx);
}

async function call(
  client: Client,
  name: string,
  args: Record<string, unknown>,
): Promise<ToolCallResult> {
  return (await client.callTool({ name, arguments: args })) as ToolCallResult;
}

/** One call under a credential bound to the person it names — any person, unknown ones included. */
async function callAs(
  name: string,
  args: Record<string, unknown> & { personId: string },
): Promise<ToolCallResult> {
  const { client, close } = await connectedClient(candidateContext(args.personId));
  try {
    return await call(client, name, args);
  } finally {
    await close();
  }
}

/**
 * Sequential verbs/writes on one pair must be strictly ordered in the fold's
 * `(occurredAt, createdAt, id)` total order, so two calls
 * inside one millisecond would tie-break on the random uuid.
 */
async function tick(): Promise<void> {
  await new Promise((resolve) => setTimeout(resolve, 5));
}

async function candidacyRows() {
  return await t.db.select().from(candidacies);
}

async function transitionRows() {
  return await t.db.select().from(candidacyTransitions);
}

const withdrawOutput = z.object(withdrawFromSelectionTool.outputSchema);
const listOutput = z.object(listSelectionsTool.outputSchema);
const getOutput = z.object(getSelectionTool.outputSchema);

interface SeedPerson {
  personId: string;
  personToken: string;
}

interface OpenSelectionRecordOptions {
  /** The published job the pair is on (the shared fixture job by default). */
  jobId?: string;
  /** The organization the job belongs to (the fixture organization by default). */
  context?: ViewerContext;
  /** The employer's stated day-of contact on the opening proposal (ADR-0217). */
  contact?: JobContact;
}

/**
 * Open one person's selection record on a job the ONLY way the canon opens
 * one (§8): exposure → the employer's proposal → the candidate's interest
 * (the pair folds MUTUAL, ADR-0084, and the mutual transition itself opens
 * the pair's conversation, ADR-0142) → the employer's first interview-slot
 * proposal, which is the entrance of the record (ADR-0089). No write here
 * names a candidacy or a thread; the record is what the entrance returns.
 * Kept inside this suite on purpose — it is the suite's own pin, not a shared
 * fixture.
 */
async function openSelectionRecord(
  person: SeedPerson,
  options: OpenSelectionRecordOptions = {},
): Promise<{ candidacyId: string; slot: InterviewSlot }> {
  const onJobId = options.jobId ?? jobId;
  const context = options.context ?? viewer;
  await seedEngineExposure(t.db, context, { personToken: person.personToken, jobId: onJobId });
  await recordInterest(t.db, context, {
    actorToken: employerToken,
    direction: "job_to_person",
    kind: "offered",
    personToken: person.personToken,
    jobId: onJobId,
    occurredAt: new Date(Date.now() - 120_000),
  });
  const mutual = await recordInterest(t.db, context, {
    actorToken: person.personToken,
    direction: "person_to_job",
    kind: "interested",
    personToken: person.personToken,
    jobId: onJobId,
    occurredAt: new Date(Date.now() - 60_000),
  });
  // The mutual transition opened the pair's one conversation — or, for a
  // person already talking to this company, turned it to this job — the
  // room the employer proposes from.
  expect(mutual.state.mutual).toBe(true);
  expect(
    await findOpenThreadForPair(t.db, {
      organizationId: context.organizationId,
      personId: person.personId,
    }),
  ).toBeDefined();
  const slot = await proposeConversationInterviewSlot(t.db, context, {
    topic: { kind: "job", jobId: onJobId },
    personId: person.personId,
    // Relative slot instants: fixed future dates expire.
    startsAt: futureSlotStart(30),
    ...(options.contact !== undefined && { contact: options.contact }),
  });
  if (slot.candidacyId === null) throw new Error("the entrance opened no selection record");
  return { candidacyId: slot.candidacyId, slot };
}

/** A person with no record anywhere yet, for the someone-else's and foreign cases. */
async function seedPerson(name: string): Promise<SeedPerson> {
  const { personId } = await createCandidateProfile(t.db, {
    resume: candidateResume({ basics: { name } }),
  });
  const personToken = first(
    await t.db.select().from(persons).where(eq(persons.id, personId)),
  ).subjectToken;
  return { personId, personToken };
}

/** A published job in ANOTHER organization with a foreign person's record on it. */
async function seedForeignRecord(): Promise<{ person: SeedPerson; candidacyId: string }> {
  const otherOrganizationId = first(
    await t.db.insert(organizations).values({ name: "other organization" }).returning(),
  ).id;
  const otherViewer: ViewerContext = {
    organizationId: otherOrganizationId,
    viewerToken: crypto.randomUUID(),
  };
  const person = await seedPerson("Taro External");
  const { jobId: foreignJobId } = await createJobPosting(t.db, otherViewer, {
    posting: publishablePosting("Foreign Role"),
  });
  await publishJobPosting(
    t.db,
    otherViewer,
    { side: "staff", personId: null },
    { jobId: foreignJobId, expectedVersion: 1 },
  );
  const { candidacyId } = await openSelectionRecord(person, {
    jobId: foreignJobId,
    context: otherViewer,
  });
  return { person, candidacyId };
}

function candidate(): SeedPerson {
  return { personId: candidateId, personToken: candidateToken };
}

describe("the selection record's entrance", () => {
  it("opens the record only through exposure → proposal → interest → conversation → the first slot proposal (0 → 1), never through this surface", async () => {
    expect(await candidacyRows()).toHaveLength(0);
    const { candidacyId, slot } = await openSelectionRecord(candidate());
    const rows = await candidacyRows();
    expect(rows).toHaveLength(1);
    expect(first(rows)).toMatchObject({ id: candidacyId, personId: candidateId, state: "applied" });
    expect(slot.candidacyId).toBe(candidacyId);
    // The entrance writes no funnel transition: the history starts at the
    // record's first move.
    expect(await transitionRows()).toHaveLength(0);
  });
});

function expectWithdrawnOutput(withdrawn: ToolCallResult, candidacyId: string) {
  expect(withdrawn.isError).toBeUndefined();
  const output = withdrawOutput.parse(withdrawn.structuredContent);
  expect(output.selection.candidacyId).toBe(candidacyId);
  expect(output.selection.jobId).toBe(jobId);
  expect(output.selection.state).toBe("withdrawn");
  expect(output.transition.from).toBe("applied");
  expect(output.transition.to).toBe("withdrawn");
  expect(output.transition.actorToken).toBe(candidateToken);
}

describe("withdraw_from_selection writes", () => {
  it("withdraws: ONE transition row with actorToken = the person (never the credential), one {withdrawn} outcome; the tool resolves the job FROM the candidacy", async () => {
    const { candidacyId } = await openSelectionRecord(candidate());

    const { client, close } = await connectedClient();
    try {
      await tick();
      // The withdraw names only the candidacy id — the job comes from the record.
      const withdrawn = await call(client, "withdraw_from_selection", {
        personId: candidateId,
        candidacyId,
      });
      expectWithdrawnOutput(withdrawn, candidacyId);

      const transitions = await transitionRows();
      expect(transitions).toHaveLength(1);
      expect(first(transitions).actorToken).toBe(candidateToken);
      // The actor is the human principal, never the credential identity.
      expect(first(transitions).actorToken).not.toBe(viewer.viewerToken);
      const outcomes = await t.db
        .select()
        .from(matchOutcomes)
        .where(eq(matchOutcomes.kind, "withdrawn"));
      expect(outcomes).toHaveLength(1);
      expect(first(outcomes).personToken).toBe(candidateToken);
    } finally {
      await close();
    }
  });

  it("refusals: already-terminal → verbatim invalid transition; someone else's / cross-organization / nonexistent → ONE identical refusal", async () => {
    // Someone else's record in the SAME organization, and a foreign one.
    const { candidacyId: someoneElses } = await openSelectionRecord(await seedPerson("Jiro Other"));
    const foreign = await seedForeignRecord();
    const { candidacyId } = await openSelectionRecord(candidate());

    const { client, close } = await connectedClient();
    try {
      await tick();
      await call(client, "withdraw_from_selection", { personId: candidateId, candidacyId });

      // Already terminal: the machine's refusal surfaces verbatim.
      await tick();
      const terminal = await call(client, "withdraw_from_selection", {
        personId: candidateId,
        candidacyId,
      });
      expect(terminal.isError).toBe(true);
      expect(first(terminal.content).text).toBe(
        "invalid selection transition: withdrawn -> withdrawn",
      );

      const cases = [
        { personId: candidateId, candidacyId: someoneElses },
        { personId: candidateId, candidacyId: foreign.candidacyId },
        { personId: candidateId, candidacyId: crypto.randomUUID() },
        { personId: crypto.randomUUID(), candidacyId },
      ];
      for (const args of cases) {
        const result = await callAs("withdraw_from_selection", args);
        expect(result.isError).toBe(true);
        expect(first(result.content).text).toBe(NO_SUCH_SELECTION);
      }
      // No transition beyond the one withdraw — in ANY organization (an
      // entrance emits no transition row).
      expect(await transitionRows()).toHaveLength(1);
    } finally {
      await close();
    }
  });

  it("a record gone between the check and the write refuses the way a record the check never found does, and writes nothing", async () => {
    const { candidacyId } = await openSelectionRecord(candidate());
    const neverFound = await callAs("withdraw_from_selection", {
      personId: candidateId,
      candidacyId: crypto.randomUUID(),
    });
    expect(neverFound).toEqual(refusalResult(NO_SUCH_SELECTION, { code: "not_found" }));

    afterTheCheck.run = async () => {
      await t.db.delete(candidacies).where(eq(candidacies.id, candidacyId));
    };
    const gone = await callAs("withdraw_from_selection", { personId: candidateId, candidacyId });
    // The step ran: the check saw the record, the write did not.
    expect(afterTheCheck.run).toBeNull();
    expect(gone).toEqual(neverFound);
    expect(await candidacyRows()).toHaveLength(0);
    expect(await transitionRows()).toHaveLength(0);
  });
});

describe("read tools (candidate-own read models, passed through)", () => {
  it("list_selections returns only personal entries by descending state_changed_at with closed markers and hides unknown or foreign people", async () => {
    const { jobId: jobB } = await createJobPosting(t.db, viewer, {
      posting: publishablePosting("Second Role"),
    });
    await publishJobPosting(
      t.db,
      viewer,
      { side: "staff", personId: null },
      { jobId: jobB, expectedVersion: 1 },
    );
    const { candidacyId: firstId } = await openSelectionRecord(candidate());
    await tick();
    await openSelectionRecord(candidate(), { jobId: jobB });
    // Someone else's record never appears on this person's list.
    await openSelectionRecord(await seedPerson("Jiro Other"));

    const { client, close } = await connectedClient();
    try {
      // Touch the FIRST record last: state_changed_at desc reorders it first.
      await tick();
      await call(client, "withdraw_from_selection", {
        personId: candidateId,
        candidacyId: firstId,
      });
      // End publication for job B after the record opened.
      await unpublishJobPosting(
        t.db,
        viewer,
        { side: "staff", personId: null },
        { jobId: jobB, expectedVersion: 1 },
      );

      const listed = await call(client, "list_selections", { personId: candidateId });
      expect(listed.isError).toBeUndefined();
      const output = listOutput.parse(listed.structuredContent);
      expect(output.selections).toHaveLength(2);
      expect(output.selections.map((entry) => entry.candidacyId)[0]).toBe(firstId);
      expect(output.selections.map((entry) => entry.endedBeforeStart)).toEqual([false, false]);
      expect(output.selections[0]?.state).toBe("withdrawn");
      expect(output.selections[0]?.jobTitle).toBe("Founding Engineer");
      expect(output.selections[0]?.jobPublished).toBe(true);
      expect(output.selections[1]?.state).toBe("applied");
      expect(output.selections[1]?.jobTitle).toBe("Second Role");
      expect(output.selections[1]?.jobPublished).toBe(false); // Publication has ended.

      const nobody = await callAs("list_selections", {
        personId: crypto.randomUUID(),
      });
      expect(nobody.isError).toBeUndefined();
      expect(nobody.structuredContent).toEqual({
        otherPartyText: { fields: ["selections[].jobTitle"], rule: OTHER_PARTY_TEXT_RULE },
        selections: [],
        nextCursor: null,
      });

      // A cross-organization person produces the same fail-closed empty list.
      await t.db.insert(organizations).values({ name: "other organization" });
      const foreign = await seedPerson("Taro External");
      const crossOrg = await callAs("list_selections", {
        personId: foreign.personId,
      });
      expect(crossOrg.isError).toBeUndefined();
      expect(crossOrg.structuredContent).toEqual({
        otherPartyText: { fields: ["selections[].jobTitle"], rule: OTHER_PARTY_TEXT_RULE },
        selections: [],
        nextCursor: null,
      });

      // The keyset walk over the person's own list and the central
      // invalid-cursor refusal.
      const callList = (args: Record<string, unknown>) =>
        call(client, "list_selections", { personId: candidateId, ...args });
      await expectPagedWalk({
        call: callList,
        itemsField: "selections",
        keyOf: (entry) => (entry as { candidacyId: string }).candidacyId,
        expectTotal: 2,
      });
      await expectInvalidCursorRefusal(callList, "list_selections");
    } finally {
      await close();
    }
  });

  it("get_selection returns the detail with the ordered timeline; someone else's / cross-organization / nonexistent refuse identically", async () => {
    const contact = { phone: "090-1234-5678", note: "Interviewer line" };
    // The opening proposal IS the record's first slot; the candidate answers
    // it, an employer-side pipeline move lands, then the candidate withdraws
    // — two ordered timeline events.
    const { candidacyId, slot } = await openSelectionRecord(candidate(), { contact });
    await tick();
    await transitionCandidacy(t.db, staffRecordViewer(viewer), {
      candidacyId,
      to: "screening_passed",
    });
    await respondToInterviewSlot(t.db, {
      personId: candidateId,
      slotId: slot.id,
      response: "accepted",
    });

    const { client, close } = await connectedClient();
    try {
      await tick();
      await call(client, "withdraw_from_selection", { personId: candidateId, candidacyId });

      const detail = await call(client, "get_selection", { personId: candidateId, candidacyId });
      expect(detail.isError).toBeUndefined();
      const output = getOutput.parse(detail.structuredContent);
      expect(output.selection.candidacyId).toBe(candidacyId);
      expect(output.selection.state).toBe("withdrawn");
      expect(output.selection.endedBeforeStart).toBe(false);
      expect(output.selection.jobTitle).toBe("Founding Engineer");
      expect(output.selection.profileVersion).toBe(1);
      expect(output.selection.transitions.map((event) => [event.from, event.to])).toEqual([
        ["applied", "screening_passed"],
        ["screening_passed", "withdrawn"],
      ]);
      expect(output.selection.transitions[1]?.actorToken).toBe(candidateToken);
      // Slots ride the detail with status, times, and the candidate's response.
      expect(output.selection.slots).toHaveLength(1);
      expect(output.selection.slots[0]?.slotId).toBe(slot.id);
      expect(output.selection.slots[0]?.status).toBe("proposed");
      expect(output.selection.slots[0]?.startsAt).toBe(slot.startsAt.toISOString());
      expect(output.selection.slots[0]?.candidateResponse).toBe("accepted");
      expect(output.selection.slots[0]?.respondedAt).not.toBeNull();
      // The slot's stated day-of contact rides the candidate's read as the
      // same raw statement the employer wrote (ADR-0217).
      expect(output.selection.slots[0]?.contact).toEqual(contact);

      // Someone else's / cross-organization / nonexistent — one identical refusal,
      // no oracle.
      const { candidacyId: someoneElses } = await openSelectionRecord(
        await seedPerson("Jiro Other"),
      );
      const foreign = await seedForeignRecord();
      for (const args of [
        { personId: candidateId, candidacyId: someoneElses },
        { personId: candidateId, candidacyId: foreign.candidacyId },
        { personId: candidateId, candidacyId: crypto.randomUUID() },
        { personId: crypto.randomUUID(), candidacyId },
      ]) {
        const result = await callAs("get_selection", args);
        expect(result.isError).toBe(true);
        expect(first(result.content).text).toBe(NO_SUCH_SELECTION);
      }
      // The candidate realm reads the person's own record ACROSS employers
      // (ADR-0070): the foreign person's own candidacy is theirs.
      const foreignOwn = await callAs("get_selection", {
        personId: foreign.person.personId,
        candidacyId: foreign.candidacyId,
      });
      expect(foreignOwn.isError).toBeUndefined();
    } finally {
      await close();
    }
  });
});

import { randomUUID } from "node:crypto";
import {
  agreements,
  closeDb,
  createStaffInvitation,
  getDb,
  impressions,
  interests,
  jobs,
  jobStaffAssignments,
  listPersonMatchCards,
  markPersonOnboarded,
  markStaffOnboarded,
  matchCards,
  matchDeclines,
  matchOutcomes,
  organizations,
  saveJobBrief,
  type Person,
  persons,
  proposeJobs,
  recordInterest,
} from "@matchwire/db";
import {
  createTestDb,
  first,
  seedEngineExposure,
  type TestDb,
  truncateAll,
} from "@matchwire/db/testing";
import {
  type EditionRegistry,
  editionMetadataSlot,
  loadEdition,
  type OrganizationRelationshipGate,
  organizationRelationshipGateSlot,
  type RelationshipAnswer,
} from "@matchwire/edition";
import {
  loadInlineEdition,
  type OneRelationshipGate,
  oneRelationshipGate,
  resetEditionState,
} from "@matchwire/edition/testing";
import { proposalRefusalTextPoint } from "@matchwire/edition";
import type { CandidateProfile } from "@matchwire/schema";
import { eq } from "drizzle-orm";
import { RouterContextProvider } from "react-router";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { signUpCandidate } from "./auth/candidate-actions.server";
import { acceptInvitation, signInStaff } from "./auth/staff-actions.server";
import { decideCandidateDecision } from "./decisions.server";
import { loadEngagementTimeline } from "./engagements.server";
import type { StaffHomeData } from "./home-staff.server";
import { i18nextMiddleware } from "./i18n/i18next.server";
import { loadMutualBand } from "./intent.server";
import enIntent from "./locales/en/intent.json";
import {
  action as candidateRoomAction,
  loader as candidateRoomLoader,
} from "./routes/candidate-detail";
import { loader as decisionsLoader } from "./routes/decisions";
import { loader as jobRoomLoader } from "./routes/job-room";
import { loader as orgHomeLoader } from "./routes/org-home";
import { loader as searchJobLoader } from "./routes/search-job";
import { CANDIDATE_PROFILE_VERSION, JOB_POSTING_VERSION } from "@matchwire/schema";

/**
 * The matching pause at the web tier (ADR-0133): the organization relationship gate.
 * Two layers are covered here — the helper's own contract (the one question of
 * the organization relationship gate: community accepts before any read, a
 * registered gate's verdict is the answer; what the real module does before it
 * has anything to refuse for, or when its derivation fails, is pinned on its
 * side), and the one
 * user-visible write it gates: the employer's interested verb, which forms a
 * new pair. The gate constrains matching VOLUME, never contact, so a job the
 * candidate already chose stays answerable while paused, unless the refusal is
 * marked to reach it (ADR-0132).
 */

// The function table of the web fragments, standing in for the two builds:
// empty, as the file itself is in a build without a module, and holding a
// function at the text point `proposal.refusal` where a case puts one.
const fragments = vi.hoisted(() => ({ texts: {} as Record<string, unknown> }));
vi.mock("./edition-web-fragment-functions.server", () => ({
  get editionWebFragmentLoads() {
    return {};
  },
  get editionWebFragmentTexts() {
    return fragments.texts;
  },
}));

// Match-ready (structured material, a desired location, an intention): the engine's
// eligibility predicate admits the person, so only the pause gates refuse.
const resume = {
  schemaVersion: CANDIDATE_PROFILE_VERSION,
  basics: { name: "Test Person" },
  skills: [{ name: "TypeScript", provenance: "provided" }],
  // Work experience satisfies the readiness check.
  work: [{ name: "Acme", position: "Engineer", provenance: "provided" }],
  desiredLocations: ["JP-13"],
  mobility: "open_to_move",
  openToWork: true,
};

let t: TestDb;
let previousUrl: string | undefined;
let organizationId: string;
let inviterId: string;
let staffCookieValue: string;
let staffPersonId: string;

beforeAll(async () => {
  t = await createTestDb();
  previousUrl = process.env.DATABASE_URL;
  process.env.DATABASE_URL = t.url;
  await closeDb();
});
afterAll(async () => {
  await closeDb();
  if (previousUrl === undefined) delete process.env.DATABASE_URL;
  else process.env.DATABASE_URL = previousUrl;
  await t.drop();
  resetEditionState();
});
beforeEach(async () => {
  await truncateAll(t.db);
  organizationId = first(
    await t.db
      .insert(organizations)
      .values({ name: "Hiring Company", requireStaffTwoFactor: false })
      .returning(),
  ).id;
  inviterId = first(
    await t.db
      .insert(persons)
      .values({
        name: "Inviter",
        email: `inviter-${randomUUID()}@example.com`,
        resume: resume as CandidateProfile,
      })
      .returning(),
  ).id;
  resetEditionState();
  fragments.texts = {};
  await loadEdition({ env: {} });
  const staff = await seedStaffSession();
  staffCookieValue = staff.cookie;
  staffPersonId = staff.personId;
});

async function seedStaffSession(): Promise<{ personId: string; cookie: string }> {
  const email = `staff-${randomUUID()}@example.com`;
  const password = "staff password 123";
  const created = await createStaffInvitation(
    getDb(),
    { organizationId },
    { email, role: "member", invitedByPersonId: inviterId },
  );
  const accepted = await acceptInvitation(new Request("http://localhost/org/invite"), {
    token: created.token,
    name: "Staff Member",
    password,
  });
  if (!accepted.ok) throw new Error("invitation acceptance failed");
  const signedIn = await signInStaff(new Request("http://localhost/org/signin"), {
    email,
    password,
  });
  if (!signedIn.ok) throw new Error("staff sign-in failed");
  const cookie = signedIn.headers
    .getSetCookie()
    .map((line) => line.split(";")[0])
    .join("; ");
  const [person] = await t.db.select().from(persons).where(eq(persons.email, email)).limit(1);
  if (person === undefined) throw new Error("staff person missing");
  return { personId: person.id, cookie };
}

const ACCEPTS: RelationshipAnswer = { accepts: true };
const REFUSES: RelationshipAnswer = {
  accepts: false,
  refusal: { reason: "test_ee_refusal", message: "test-ee refuses this one" },
};

/** The job's arm refusing, in the module's own words. */
const JOB_REFUSES: RelationshipAnswer = {
  accepts: false,
  refusal: { reason: "test_ee_job_refusal", message: "test-ee closes this one job" },
};

/**
 * The one question's answer: `paused` refuses both acts (the zero-balance
 * stop), `reserved` refuses the proposal alone (the hold).
 */
function gateStub(paused: boolean, reserved = false): OneRelationshipGate {
  return oneRelationshipGate(({ action }) =>
    paused || (reserved && action === "propose") ? REFUSES : ACCEPTS,
  );
}

/** Boot a fake EE that registers its metadata and the one gate, nothing else. */
async function loadGate(gate: OrganizationRelationshipGate = gateStub(false)): Promise<void> {
  await loadInlineEdition((registry: EditionRegistry) => {
    registry.register(editionMetadataSlot, { name: "test-ee", version: "0.0.0" });
    registry.register(organizationRelationshipGateSlot, gate);
  });
}

async function seedPublishedJob(): Promise<string> {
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
          hiringOrganization: { name: "Hiring Company" },
        },
        publishedAt: new Date(),
      })
      .returning(),
  ).id;
}

async function seedCandidate(name: string): Promise<Person> {
  return first(
    await t.db
      .insert(persons)
      .values({ name, resume: resume as CandidateProfile })
      .returning(),
  );
}

/** The room's proposal (the employer's one move), driven through the real action. */
async function runProposal(
  personId: string,
  jobId: string,
  locale?: string,
  matchedJobId?: string,
): Promise<unknown> {
  const form = new FormData();
  form.set("_action", "propose");
  form.append("jobIds", jobId);
  if (matchedJobId !== undefined) form.set("matchedJobId", matchedJobId);
  const request = new Request(
    `http://localhost/candidates/${personId}?job=${encodeURIComponent(jobId)}`,
    {
      method: "POST",
      headers: {
        cookie: staffCookieValue,
        ...(locale !== undefined && { "accept-language": locale }),
      },
      body: form,
    },
  );
  const context = new RouterContextProvider();
  const params = { personId };
  let result: unknown;
  await i18nextMiddleware({ request, context, params } as never, async () => {
    try {
      result = await candidateRoomAction({ request, context, params } as unknown as Parameters<
        typeof candidateRoomAction
      >[0]);
    } catch (thrown) {
      result = thrown;
    }
    return new Response(null);
  });
  return result;
}

const statusOf = (result: unknown): number | undefined =>
  (result as { init?: { status?: number } }).init?.status ?? (result as { status?: number }).status;

async function countInterests(jobId: string): Promise<number> {
  return (await t.db.select().from(interests).where(eq(interests.jobId, jobId))).length;
}

describe("the proposal while paused", () => {
  it("says the module's own sentence for its word when a function stands at the text point `proposal.refusal`, 409, and writes nothing", async () => {
    await loadGate(gateStub(true));
    const jobId = await seedPublishedJob();
    const candidate = await seedCandidate("Fumiko Refusal");
    await seedEngineExposure(
      t.db,
      { organizationId },
      { personToken: candidate.subjectToken, jobId },
    );
    const sentence = "test-ee: This proposal is currently unavailable.";
    const text = vi.fn(({ reason }: { reason: string }) =>
      reason === REFUSES.refusal.reason ? sentence : null,
    );
    fragments.texts = { [proposalRefusalTextPoint.id]: text };
    const result = await runProposal(candidate.id, jobId, "en");
    expect(statusOf(result)).toBe(409);
    expect((result as { data?: { error?: string } }).data?.error).toBe(sentence);
    // The point was handed the relayed word and the request's translator, and nothing else.
    expect(text).toHaveBeenCalledTimes(1);
    expect(Object.keys(text.mock.calls[0]?.[0] ?? {}).sort()).toEqual(["reason", "t"]);
    expect(await countInterests(jobId)).toBe(0);
  });

  it("still answers a candidate who already chose the job (inbound exemption)", async () => {
    await loadGate(gateStub(true));
    const jobId = await seedPublishedJob();
    const candidate = await seedCandidate("Hana Applicant");
    await recordInterest(
      t.db,
      { organizationId },
      {
        actorToken: candidate.subjectToken,
        direction: "person_to_job",
        kind: "interested",
        personToken: candidate.subjectToken,
        jobId,
        occurredAt: new Date(Date.now() - 60_000),
      },
    );
    const result = await runProposal(candidate.id, jobId);
    expect(result).toBeInstanceOf(Response);
    expect((result as Response).status).toBe(302);
    // The employer's row landed on top of the candidate's — the pair is mutual.
    expect(await countInterests(jobId)).toBe(2);
  });

  it.each(["organization", "job"])("a %s pause keeps the omitted card", async (source) => {
    const marked = { ...REFUSES.refusal, appliesToChosenJobs: true } as const;
    const chosenJob = await seedPublishedJob();
    const gate = oneRelationshipGate(({ includeJobRefusals }) =>
      source === "organization"
        ? { accepts: false, refusal: marked }
        : {
            accepts: true,
            ...(includeJobRefusals && {
              jobRefusals: new Map([[chosenJob, JOB_REFUSES.refusal]]),
            }),
          },
    );
    await loadGate(gate);
    const sentence = "test-ee: This proposal is currently unavailable.";
    fragments.texts = { [proposalRefusalTextPoint.id]: () => sentence };
    const matchedJob = await seedPublishedJob();
    const candidate = await seedCandidate("Nao Applicant");
    await seedEngineExposure(
      t.db,
      { organizationId },
      { personToken: candidate.subjectToken, jobId: matchedJob },
    );
    await t.db.insert(matchCards).values({
      personId: candidate.id,
      jobId: matchedJob,
      organizationId,
      round: 1,
      position: 0,
    });
    await recordInterest(
      t.db,
      { organizationId },
      {
        actorToken: candidate.subjectToken,
        direction: "person_to_job",
        kind: "interested",
        personToken: candidate.subjectToken,
        jobId: chosenJob,
        occurredAt: new Date(Date.now() - 60_000),
      },
    );
    const result = await runProposal(candidate.id, chosenJob, "en", matchedJob);
    expect(statusOf(result)).toBe(409);
    expect((result as { data?: { error?: string } }).data?.error).toBe(sentence);
    // The match card's path hands the writer's transaction over too.
    const handed = gate.calls.at(-1)?.db as { rollback?: unknown } | undefined;
    expect(typeof handed?.rollback).toBe("function");
    // The candidate's own row stands alone, and the matched job was not passed.
    expect(await countInterests(chosenJob)).toBe(1);
    expect(await t.db.select().from(matchDeclines)).toHaveLength(0);
  });

  it("refuses a cold pair on a JOB the gate closes with 409 (the relayed refusal) and writes nothing; the organization's other job keeps accepting", async () => {
    const cappedJob = await seedPublishedJob();
    const openJob = await seedPublishedJob();
    const gate = oneRelationshipGate(({ jobId }) => (jobId === cappedJob ? JOB_REFUSES : ACCEPTS));
    await loadGate(gate);
    const candidate = await seedCandidate("Jiro Cold");
    await seedEngineExposure(
      t.db,
      { organizationId },
      { personToken: candidate.subjectToken, jobId: cappedJob },
    );

    const refused = await runProposal(candidate.id, cappedJob);
    expect(statusOf(refused)).toBe(409);
    expect((refused as { data?: { error?: string } }).data?.error).toContain(
      JOB_REFUSES.refusal.reason,
    );
    expect(await countInterests(cappedJob)).toBe(0);
    // The organization's arm, then the job's for the act of proposing.
    const { db: handed, ...asked } = gate.calls.at(-1) ?? {};
    expect(asked).toEqual({ organizationId, action: "propose", jobId: cappedJob });
    // Asked from inside the writer's transaction, which rides the question.
    expect(typeof (handed as { rollback?: unknown } | undefined)?.rollback).toBe("function");

    // The SAME organization's other job keeps accepting the verb.
    await seedEngineExposure(
      t.db,
      { organizationId },
      { personToken: candidate.subjectToken, jobId: openJob },
    );
    const allowed = await runProposal(candidate.id, openJob);
    expect(allowed).toBeInstanceOf(Response);
    expect((allowed as Response).status).toBe(302);
    expect(await countInterests(openJob)).toBe(1);
  });

  it("community writes the verb on a job with a captured opening — no gate, no cap (the caps are the EE module's)", async () => {
    const jobId = await seedPublishedJob();
    await t.db.insert(matchOutcomes).values({
      organizationId,
      jobId,
      agreementId: null,
      personToken: randomUUID(),
      provenance: "provided",
      occurredAt: new Date(),
      kind: "mutual_interest",
      detail: null,
    });
    const candidate = await seedCandidate("Shiro Joint");
    await seedEngineExposure(
      t.db,
      { organizationId },
      { personToken: candidate.subjectToken, jobId },
    );
    const result = await runProposal(candidate.id, jobId);
    expect(result).toBeInstanceOf(Response);
    expect((result as Response).status).toBe(302);
    expect(await countInterests(jobId)).toBe(1);
  });
});

describe("web tier proposal hold", () => {
  it("AC4: refuses a matched-but-cold pair with 409 and the module's own reason word carried through verbatim, writes nothing; the organization's arm is one read whichever act the module refuses", async () => {
    await loadGate(gateStub(false, true));
    const jobId = await seedPublishedJob();
    const candidate = await seedCandidate("Taro Reserved");
    await seedEngineExposure(
      t.db,
      { organizationId },
      { personToken: candidate.subjectToken, jobId },
    );
    const relayed = enIntent.refusal.fallback.replace("{reason}", REFUSES.refusal.reason);
    const result = await runProposal(candidate.id, jobId, "en");
    expect(statusOf(result)).toBe(409);
    expect((result as { data?: { error?: string } }).data?.error).toBe(relayed);
    expect(await countInterests(jobId)).toBe(0);
    // A module refusing both acts answers the one proposal question the same
    // way: the route reads one answer and relays its word.
    const gate = gateStub(true, true);
    await loadGate(gate);
    const paused = await runProposal(candidate.id, jobId, "en");
    expect(statusOf(paused)).toBe(409);
    expect((paused as { data?: { error?: string } }).data?.error).toBe(relayed);
    expect(gate.calls).toHaveLength(1);
    const { db: handed, ...asked } = gate.calls[0] ?? {};
    expect(asked).toEqual({ organizationId, action: "propose" });
    // Asked from inside the writer's transaction, which rides the question.
    expect(typeof (handed as { rollback?: unknown } | undefined)?.rollback).toBe("function");
    expect(await countInterests(jobId)).toBe(0);
  });
});

/** Run a staff route loader as the router would (real i18next middleware first), for the seeded staff cookie. */
async function runStaffLoader<T>(
  load: (args: never) => Promise<unknown>,
  url: string,
  params: Record<string, string>,
): Promise<T> {
  const request = new Request(url, { headers: { cookie: staffCookieValue } });
  const context = new RouterContextProvider();
  let result: unknown;
  await i18nextMiddleware({ request, context, params } as never, async () => {
    result = await load({ request, context, params } as never);
    return new Response(null);
  });
  return result as T;
}

type RoomLoaderData = {
  matchingPaused: boolean;
  roomMatches: { personId: string }[];
  roomKnown: { person: { personId: string } }[];
  matchExclusions: unknown;
};

type CandidateLoaderData = { view: { kind: string; job?: unknown } | null };

type StaffDecisionsData = {
  matchingPaused: boolean;
  tab: string | null;
  tabs: string[];
  counts: Record<string, number>;
  entries: unknown[];
};

describe("the company's faces at zero credit", () => {
  /**
   * A published job the staff member owns, with the band's two arms standing
   * on it: an engine-drawn card and a search-origin interest. The owner seat
   * routes the home's matched section; the shell's onboarding gate is met.
   */
  async function seedBand(): Promise<{ jobId: string; drawn: Person; searcher: Person }> {
    const jobId = await seedPublishedJob();
    await markStaffOnboarded(getDb(), { organizationId }, { personId: staffPersonId });
    await t.db
      .insert(jobStaffAssignments)
      .values({ organizationId, jobId, personId: staffPersonId, role: "owner" });
    const drawn = await seedCandidate("Taro Drawn");
    await t.db
      .insert(matchCards)
      .values({ personId: drawn.id, jobId, organizationId, round: 1, position: 0 });
    const searcher = await seedCandidate("Kito Search");
    await recordInterest(
      t.db,
      { organizationId },
      {
        actorToken: searcher.subjectToken,
        direction: "person_to_job",
        kind: "interested",
        personToken: searcher.subjectToken,
        jobId,
      },
    );
    return { jobId, drawn, searcher };
  }

  const impressionCount = async (): Promise<number> =>
    (await t.db.select().from(impressions)).length;

  const home = (): Promise<StaffHomeData> =>
    runStaffLoader<StaffHomeData>(orgHomeLoader, "http://localhost/org", {});
  const room = (jobId: string): Promise<RoomLoaderData> =>
    runStaffLoader<RoomLoaderData>(jobRoomLoader, `http://localhost/jobs/${jobId}`, { jobId });
  const candidatePage = (personId: string, search = ""): Promise<CandidateLoaderData> =>
    runStaffLoader<CandidateLoaderData>(
      candidateRoomLoader,
      `http://localhost/candidates/${personId}${search}`,
      { personId },
    );

  it("AC1/AC3/AC5/AC10: the home reads the pause once through the shell — the badge counts no matched candidate, the bucket is empty without exposure, the board's people line is not read; when the balance returns the next read is today's", async () => {
    const { jobId } = await seedBand();
    await loadGate(gateStub(true));
    const paused = await home();
    expect(paused.shell.matchingPaused).toBe(true);
    expect(paused.shell.decisionCount).toBe(0);
    expect(paused.top.matched).toEqual({ entries: [], totalCount: 0 });
    expect(paused.board?.find((job) => job.jobId === jobId)?.peopleCount).toBeNull();
    expect(await impressionCount()).toBe(0);

    // No stored state: with balance the same read carries both rows, the
    // engine row's exposure, the badge and the board's line.
    await loadGate();
    const open = await home();
    expect(open.shell.matchingPaused).toBe(false);
    expect(open.top.matched.totalCount).toBe(2);
    expect(open.shell.decisionCount).toBe(2);
    expect(open.board?.find((job) => job.jobId === jobId)?.peopleCount).toBe(2);
    expect(await impressionCount()).toBe(1);
  });

  it("AC2: /org/decisions keeps the matched tab without a count and reads no card while paused", async () => {
    await seedBand();
    await loadGate(gateStub(true));
    const page = await runStaffLoader<StaffDecisionsData>(
      decisionsLoader,
      "http://localhost/org/decisions",
      {},
    );
    expect(page.matchingPaused).toBe(true);
    expect(page.tabs).toEqual(["matched"]);
    expect(page.tab).toBe("matched");
    expect(page.counts.matched).toBe(0);
    expect(page.entries).toEqual([]);
    expect(await impressionCount()).toBe(0);
  });

  it("AC4: the job room's band reads neither arm and exposes nothing while paused; with balance both arms stand", async () => {
    const { jobId, drawn, searcher } = await seedBand();
    await loadGate(gateStub(true));
    const paused = await room(jobId);
    expect(paused.matchingPaused).toBe(true);
    expect(paused.roomMatches).toEqual([]);
    expect(paused.roomKnown).toEqual([]);
    expect(paused.matchExclusions).toBeNull();
    expect(await impressionCount()).toBe(0);

    await loadGate();
    const open = await room(jobId);
    expect(open.matchingPaused).toBe(false);
    expect(open.roomMatches.map((row) => row.personId)).toEqual([drawn.id, searcher.id]);
    expect(await impressionCount()).toBe(1);
  });

  it("AC6: the candidate page while paused — a person the organization is not mutual with reads the paused arm at 200 with only the way back; a mutual person keeps the room; an unknown id and a candidate who never surfaced to the staff member are the not-found before any pause read", async () => {
    const { jobId, drawn } = await seedBand();
    const mutual = await seedCandidate("Hana Mutual");
    // A mutual pair begins with the candidate's own interested on the job.
    await recordInterest(
      t.db,
      { organizationId },
      {
        actorToken: mutual.subjectToken,
        direction: "person_to_job",
        kind: "interested",
        personToken: mutual.subjectToken,
        jobId,
      },
    );
    await t.db.insert(matchOutcomes).values({
      organizationId,
      personToken: mutual.subjectToken,
      jobId,
      kind: "mutual_interest",
      provenance: "observed",
      occurredAt: new Date(),
    });
    const unmet = await seedCandidate("Saburo Unseen");
    const gate = gateStub(true);
    await loadGate(gate);

    const marker = "Only staff can approve the higher salary";
    await saveJobBrief(t.db, { organizationId }, { jobId, brief: { salaryLatitude: marker } });
    const cold = await candidatePage(drawn.id, `?job=${jobId}`);
    expect(cold.view).toEqual({ kind: "paused", job: { jobId, title: "Founding Engineer" } });
    expect(JSON.stringify(cold)).not.toContain("Taro Drawn");
    expect(JSON.stringify(cold)).not.toContain(marker);
    const bare = await candidatePage(drawn.id);
    expect(bare.view).toEqual({ kind: "paused", job: null });

    const warm = await candidatePage(mutual.id);
    expect(warm.view?.kind).toBe("anonymous");

    const before = gate.calls.length;
    for (const missing of [randomUUID(), unmet.id]) {
      const gone = (await candidatePage(missing)) as unknown as {
        data: { view: unknown };
        init: { status: number };
      };
      expect(gone.init.status).toBe(404);
      expect(gone.data.view).toBeNull();
    }
    expect(gate.calls.length).toBe(before);
  });

  it("AC9: the mutual band and the mutual person's room are the same at zero credit as with balance", async () => {
    const { jobId } = await seedBand();
    // A real mutual pair: the candidate chose the job, the company answered
    // (the inbound exemption forms the pair under an unmarked refusal).
    const chooser = await seedCandidate("Jiro Selected");
    await recordInterest(
      t.db,
      { organizationId },
      {
        actorToken: chooser.subjectToken,
        direction: "person_to_job",
        kind: "interested",
        personToken: chooser.subjectToken,
        jobId,
      },
    );
    await loadGate();
    expect(statusOf(await runProposal(chooser.id, jobId))).not.toBe(409);
    const bandOpen = await loadMutualBand({ organizationId }, staffPersonId, jobId);
    expect(bandOpen.map((row) => row.person.personId)).toEqual([chooser.id]);
    const roomOpen = await candidatePage(chooser.id, `?job=${jobId}`);

    await loadGate(gateStub(true));
    expect(await loadMutualBand({ organizationId }, staffPersonId, jobId)).toEqual(bandOpen);
    expect(await candidatePage(chooser.id, `?job=${jobId}`)).toEqual(roomOpen);
  });

  it("AC11: the community edition and a registered gate that accepts everyone read every face as with balance", async () => {
    const { jobId } = await seedBand();
    // `beforeEach` loaded the community edition: no gate at all.
    const community = await home();
    expect(community.shell.matchingPaused).toBe(false);
    expect(community.top.matched.totalCount).toBe(2);
    expect(community.board?.find((job) => job.jobId === jobId)?.peopleCount).toBe(2);
    expect((await room(jobId)).roomMatches).toHaveLength(2);

    // A registered gate that accepts everyone: every face reads as community.
    // What a real module does before it has anything to refuse for is pinned
    // on its own side; this tier reads the verdict.
    await loadGate(gateStub(false));
    const dark = await home();
    expect(dark.shell.matchingPaused).toBe(false);
    expect(dark.top.matched.totalCount).toBe(2);
    expect(dark.board?.find((job) => job.jobId === jobId)?.peopleCount).toBe(2);
    expect((await room(jobId)).roomMatches).toHaveLength(2);
  });
});

describe("the candidate's faces at zero credit", () => {
  interface SignedInCandidate {
    request: () => Request;
    cookie: string;
    personId: string;
    subjectToken: string;
  }

  async function signedInCandidate(): Promise<SignedInCandidate> {
    const email = `cand-${randomUUID()}@example.com`;
    const result = await signUpCandidate(
      new Request("http://localhost/signin", { headers: { "accept-language": "en" } }),
      { email, password: "correct horse battery" },
    );
    const hasSignUpFailed = !("ok" in result && result.ok);
    if (hasSignUpFailed) throw new Error("sign-up failed");
    const cookie = result.headers
      .getSetCookie()
      .map((value) => value.split(";")[0])
      .join("; ");
    const [person] = await t.db.select().from(persons).where(eq(persons.email, email)).limit(1);
    if (person === undefined) throw new Error("sign-up anchored no person");
    await markPersonOnboarded(getDb(), { personId: person.id });
    await t.db
      .update(persons)
      .set({ resume: resume as CandidateProfile })
      .where(eq(persons.id, person.id));
    return {
      request: () => new Request("http://localhost/decisions", { headers: { cookie } }),
      cookie,
      personId: person.id,
      subjectToken: person.subjectToken,
    };
  }

  /** The candidate's job page through the i18n middleware, the way the framework composes it. */
  async function jobPage(cookie: string, jobId: string): Promise<unknown> {
    const request = new Request(`http://localhost/search/${jobId}`, { headers: { cookie } });
    const context = new RouterContextProvider();
    const params = { jobId };
    let result: unknown;
    await i18nextMiddleware({ request, context, params } as never, async () => {
      result = await searchJobLoader({ request, context, params } as never);
      return new Response(null);
    });
    return result;
  }

  const staffToken = async (): Promise<string> =>
    first(await t.db.select().from(persons).where(eq(persons.id, staffPersonId))).subjectToken;

  it.each(["organization", "job"])("a %s pause preserves an offer", async (source) => {
    const jobId = await seedPublishedJob();
    const person = await signedInCandidate();
    await seedEngineExposure(t.db, { organizationId }, { personToken: person.subjectToken, jobId });
    await loadGate();
    expect(statusOf(await runProposal(person.personId, jobId))).not.toBe(409);
    const standing = await listPersonMatchCards(getDb(), { personId: person.personId });
    expect(standing.map((card) => card.jobId)).toEqual([jobId]);
    expect(standing[0]?.proposalOfferedAt).not.toBeNull();

    const gate =
      source === "organization"
        ? gateStub(true)
        : oneRelationshipGate((q) => (q.jobId === jobId ? JOB_REFUSES : ACCEPTS));
    await loadGate(gate);
    const refused = await decideCandidateDecision(person.request(), {
      kind: "match",
      jobId,
      answer: "interested",
    });
    expect(refused).toEqual({ refused: "job_not_accepting" });
    expect(gate.calls.at(-1)).toMatchObject({
      organizationId,
      jobId,
      action: "start",
      heldPlaces: 0,
    });
    expect(typeof (gate.calls.at(-1)?.db as { rollback?: unknown })?.rollback).toBe("function");
    expect(await listPersonMatchCards(getDb(), { personId: person.personId })).toEqual(standing);
    expect(await countInterests(jobId)).toBe(1);
    expect(await t.db.select().from(matchOutcomes)).toHaveLength(0);
    // The pair's job page wears the paused face while the card stands.
    expect(await jobPage(person.cookie, jobId)).toMatchObject({ face: "paused" });

    await loadGate();
    const answered = await decideCandidateDecision(person.request(), {
      kind: "match",
      jobId,
      answer: "interested",
    });
    expect(answered).toEqual({ ok: true, mutual: true, final: true });
    expect(await countInterests(jobId)).toBe(2);
    expect(await t.db.select().from(matchOutcomes)).toHaveLength(1);
  });

  it("AC7: the terms proposal's interested at zero is job_not_accepting with the proposal left open; pass asks no gate; with balance the same record becomes mutual", async () => {
    const jobId = await seedPublishedJob();
    const person = await signedInCandidate();
    await seedEngineExposure(t.db, { organizationId }, { personToken: person.subjectToken, jobId });
    const proposed = await proposeJobs(
      getDb(),
      { organizationId },
      {
        actorToken: await staffToken(),
        personToken: person.subjectToken,
        jobIds: [],
        terms: true,
      },
    );
    const agreementId = proposed.terms?.agreementId as string;

    let gate = gateStub(true);
    await loadGate(gate);
    const refused = await decideCandidateDecision(person.request(), {
      kind: "proposal",
      organizationId,
      agreementId,
      answer: "interested",
    });
    expect(refused).toEqual({ refused: "job_not_accepting" });
    expect(gate.calls).toEqual([{ organizationId, action: "start" }]);
    expect(await t.db.select().from(agreements)).toMatchObject([
      { id: agreementId, answer: null, answeredAt: null },
    ]);

    await loadGate();
    const answered = await decideCandidateDecision(person.request(), {
      kind: "proposal",
      organizationId,
      agreementId,
      answer: "interested",
    });
    expect(answered).toMatchObject({ ok: true });
    expect((answered as { threadId?: string }).threadId).toBeDefined();

    // A pass never asks the gate (a second person's record).
    const other = await signedInCandidate();
    await seedEngineExposure(t.db, { organizationId }, { personToken: other.subjectToken, jobId });
    const otherProposed = await proposeJobs(
      getDb(),
      { organizationId },
      {
        actorToken: await staffToken(),
        personToken: other.subjectToken,
        jobIds: [],
        terms: true,
      },
    );
    gate = gateStub(true);
    await loadGate(gate);
    const passed = await decideCandidateDecision(other.request(), {
      kind: "proposal",
      organizationId,
      agreementId: otherProposed.terms?.agreementId as string,
      answer: "pass",
    });
    expect(passed).toEqual({ ok: true });
    expect(gate.calls).toEqual([]);
  });

  it("AC11: a mutual pair's conversation read is the same at zero as with balance, and the pair's job page wears the paused face", async () => {
    const jobId = await seedPublishedJob();
    const person = await signedInCandidate();
    await loadGate();
    const chose = await decideCandidateDecision(person.request(), {
      kind: "match",
      jobId,
      answer: "interested",
    });
    expect(chose).toEqual({ ok: true });
    expect(statusOf(await runProposal(person.personId, jobId))).not.toBe(409);
    const timelineOpen = await loadEngagementTimeline({ personId: person.personId, jobId });
    expect(timelineOpen?.threadId).toBeTruthy();
    const bandOpen = await loadMutualBand({ organizationId }, staffPersonId, jobId);
    expect(bandOpen.map((row) => row.person.personId)).toEqual([person.personId]);

    await loadGate(gateStub(true));
    expect(await loadEngagementTimeline({ personId: person.personId, jobId })).toEqual(
      timelineOpen,
    );
    expect(await loadMutualBand({ organizationId }, staffPersonId, jobId)).toEqual(bandOpen);
    expect(await jobPage(person.cookie, jobId)).toMatchObject({ face: "paused" });
  });

  it("AC12: the community edition and a registered gate that accepts everyone read the candidate's faces as with balance", async () => {
    const jobId = await seedPublishedJob();
    const person = await signedInCandidate();
    // `beforeEach` loaded the community edition: no gate at all.
    expect(await jobPage(person.cookie, jobId)).toMatchObject({ jobId, mine: {} });
    // A registered gate that accepts everyone reads the same face.
    await loadGate(gateStub(false));
    expect(await jobPage(person.cookie, jobId)).toMatchObject({ jobId, mine: {} });
    const chose = await decideCandidateDecision(person.request(), {
      kind: "match",
      jobId,
      answer: "interested",
    });
    expect(chose).toEqual({ ok: true });
    expect(await countInterests(jobId)).toBe(1);
  });
});

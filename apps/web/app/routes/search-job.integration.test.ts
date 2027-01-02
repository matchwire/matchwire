import { randomUUID } from "node:crypto";
import {
  candidateJobAssessments,
  upsertCandidateJobAssessment,
  closeDb,
  getDb,
  createImportSources,
  getMaterialPrivacySummaryForPerson,
  getSharedContactsForOrganization,
  grantConsent,
  readIdentityRecordForPair,
  setMaterialDisclosurePolicy,
  setDisclosurePolicy,
  interests,
  jobs,
  markPersonOnboarded,
  matchCards,
  occupations,
  organizations,
  persons,
  upsertOccupationVocabulary,
  addCandidateRefusal,
  candidacies,
  endSelection,
  recordInterest,
  setInterestNoteDraft,
  requisitions,
  saveJobBrief,
} from "@matchwire/db";
import {
  createTestDb,
  first,
  openCandidacyForTest,
  seedEngineExposure,
  type TestDb,
  truncateAll,
} from "@matchwire/db/testing";
import {
  CANDIDATE_PROFILE_VERSION,
  type InterestKind,
  JOB_POSTING_VERSION,
  publicJobPostingView,
  resolveInterestState,
} from "@matchwire/schema";
import { asc, eq } from "drizzle-orm";
import { RouterContextProvider } from "react-router";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { signUpCandidate } from "../auth/candidate-actions.server";
import { loadPausedOrganizations, restoreCommunityEdition } from "../testing/paused-organizations";
import { i18nextMiddleware } from "../i18n/i18next.server";
import { action, loader } from "./search-job";

/**
 * With a real database (ADR-0056), the job-detail interest action accepts
 * exactly its closed kind set — the three gestures plus `withdrawn`, the
 * interested toast's undo compensation (docs/decisions/0138) — and refuses
 * everything else with a typed 400 before any write. Undo is an APPEND: the interested →
 * withdrawn pair stays in the ledger as two rows.
 */

let t: TestDb;
let previousUrl: string | undefined;
let organizationId: string;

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
});

beforeEach(async () => {
  await truncateAll(t.db);
  organizationId = first(
    await t.db.insert(organizations).values({ name: "matchwire" }).returning(),
  ).id;
});

interface SignedInCandidate {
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
  const rows = await t.db
    .select()
    .from(persons)
    .where(eq(persons.email, email))
    .orderBy(asc(persons.createdAt), asc(persons.id));
  const person = rows.at(-1);
  if (person === undefined) throw new Error("sign-up anchored no person");
  await markPersonOnboarded(getDb(), { personId: person.id });
  return { cookie, personId: person.id, subjectToken: person.subjectToken };
}

async function seedPublishedJob(
  title = "Founding Engineer",
  company = organizationId,
): Promise<string> {
  return first(
    await t.db
      .insert(jobs)
      .values({
        organizationId: company,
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
  ).id;
}

async function runWithI18n<T>(
  request: Request,
  params: Record<string, string>,
  fn: (context: RouterContextProvider) => Promise<T>,
): Promise<T> {
  const context = new RouterContextProvider();
  let result!: T;
  await (
    i18nextMiddleware as unknown as (
      args: { request: Request; context: RouterContextProvider; params: Record<string, string> },
      next: () => Promise<unknown>,
    ) => Promise<unknown>
  )({ request, context, params }, async () => {
    result = await fn(context);
    return undefined;
  });
  return result;
}

type Unwrapped<T> = T extends { type: string; data: infer D } ? D : T;

function payloadOf<T>(result: T): Unwrapped<T> {
  const isWrappedPayload =
    typeof result === "object" &&
    result !== null &&
    "type" in result &&
    (result as { type: unknown }).type === "DataWithResponseInit";
  if (isWrappedPayload) {
    return (result as unknown as { data: Unwrapped<T> }).data;
  }
  return result as Unwrapped<T>;
}

const postInterest = async (cookie: string, jobId: string, kind: string) => {
  const url = `http://localhost/search/${jobId}`;
  const body = new URLSearchParams({ _action: "record-interest", kind });
  return runWithI18n(
    new Request(url, {
      method: "POST",
      body,
      headers: { cookie, "content-type": "application/x-www-form-urlencoded" },
    }),
    { jobId },
    (context) =>
      action({
        request: new Request(url, {
          method: "POST",
          body: new URLSearchParams({ _action: "record-interest", kind }),
          headers: { cookie, "content-type": "application/x-www-form-urlencoded" },
        }),
        params: { jobId },
        context,
      } as never),
  );
};

const pairKinds = async (subjectToken: string, jobId: string) =>
  (
    await t.db
      .select()
      .from(interests)
      .where(eq(interests.jobId, jobId))
      .orderBy(asc(interests.createdAt), asc(interests.id))
  )
    .filter((row) => row.personToken === subjectToken)
    .map((row) => row.kind);

const SRE_VOCAB_URI = "http://data.europa.eu/esco/occupation/test-search-job-sre";

describe("/search/:jobId uses the viewer's language for both occupations (D-119)", () => {
  it("shows both the job and preferred occupations in Traditional Chinese for zh-Hant viewers despite the stored name sre", async () => {
    await upsertOccupationVocabulary(t.db, {
      entries: [
        {
          escoUri: SRE_VOCAB_URI,
          names: {
            en: "site reliability engineer",
            ja: "サイト信頼性エンジニア",
            zhHans: "网站可靠性工程师",
            zhHant: "網站可靠性工程師",
          },
        },
      ],
    });
    const [sre] = await t.db
      .select({ id: occupations.id })
      .from(occupations)
      .where(eq(occupations.escoUri, SRE_VOCAB_URI));
    if (sre === undefined) throw new Error("the seeded occupation is missing");
    const session = await signedInCandidate();
    await t.db
      .update(persons)
      .set({
        resume: {
          schemaVersion: CANDIDATE_PROFILE_VERSION,
          basics: { name: "Candidate" },
          desiredLocations: ["JP"],
          desiredOccupations: [{ id: sre.id, name: "sre" }],
        },
      })
      .where(eq(persons.id, session.personId));
    const jobId = first(
      await t.db
        .insert(jobs)
        .values({
          organizationId,
          title: "Founding SRE",
          posting: {
            schemaVersion: JOB_POSTING_VERSION,
            title: "Founding SRE",
            description: "Keep the marketplace up.",
            hiringOrganization: { name: "matchwire" },
            occupations: [{ id: sre.id, name: "ＳＲＥ" }],
          },
          publishedAt: new Date(),
        })
        .returning(),
    ).id;
    const url = `http://localhost/search/${jobId}`;
    const loaded = payloadOf(
      await runWithI18n(
        new Request(url, { headers: { cookie: session.cookie, "accept-language": "zh-Hant" } }),
        { jobId },
        (context) =>
          loader({
            request: new Request(url, {
              headers: { cookie: session.cookie, "accept-language": "zh-Hant" },
            }),
            params: { jobId },
            context,
          } as never),
      ),
    ) as {
      posting: { occupations?: Array<{ id: string; name: string }> };
      frameProfile: { desiredOccupations?: Array<{ id: string; name: string }> };
    };
    expect(loaded.posting.occupations).toEqual([{ id: sre.id, name: "網站可靠性工程師" }]);
    expect(loaded.frameProfile.desiredOccupations).toEqual([
      { id: sre.id, name: "網站可靠性工程師" },
    ]);
  });
});

describe("job detail interest action — allowed kinds and append-only undo", () => {
  it("accepts withdrawn and appends interested followed by withdrawn to the ledger", async () => {
    const session = await signedInCandidate();
    const jobId = await seedPublishedJob();

    const interestedResult = payloadOf(await postInterest(session.cookie, jobId, "interested"));
    // A lone interested does not complete the pair: the toast keeps its undo.
    expect(interestedResult).toMatchObject({ ok: true, verb: "interested", mutual: false });

    const withdrawnResult = payloadOf(await postInterest(session.cookie, jobId, "withdrawn"));
    expect(withdrawnResult).toMatchObject({ ok: true, verb: "withdrawn" });

    // Append, never erase (docs/decisions/0138 rule 4): both rows remain.
    expect(await pairKinds(session.subjectToken, jobId)).toEqual(["interested", "withdrawn"]);
  });

  it("without a card, mutual interest survives undo-interest and record-interest kind=withdrawn with 400, English intent:refusal.already_mutual and no writes", async () => {
    const session = await signedInCandidate();
    const jobId = await seedPublishedJob();
    // The search page's interested forms the pair (inbound), then the employer
    // proposes: mutual, with no match card on either side.
    expect(payloadOf(await postInterest(session.cookie, jobId, "interested"))).toMatchObject({
      ok: true,
      verb: "interested",
      mutual: false,
    });
    const completed = await recordInterest(
      t.db,
      { organizationId },
      {
        actorToken: randomUUID(),
        direction: "job_to_person",
        kind: "offered",
        personToken: session.subjectToken,
        jobId,
      },
    );
    expect(completed.state.mutual).toBe(true);

    const url = `http://localhost/search/${jobId}`;
    const undoRequest = () =>
      new Request(url, {
        method: "POST",
        body: new URLSearchParams({ _action: "undo-interest" }),
        headers: { cookie: session.cookie, "content-type": "application/x-www-form-urlencoded" },
      });
    const undo = await runWithI18n(undoRequest(), { jobId }, (context) =>
      action({ request: undoRequest(), params: { jobId }, context } as never),
    );
    expect((undo as { init?: { status?: number } }).init?.status).toBe(400);
    expect(payloadOf(undo)).toEqual({ error: "Interest is mutual now, so it cannot be undone." });
    const noJs = await postInterest(session.cookie, jobId, "withdrawn");
    expect((noJs as { init?: { status?: number } }).init?.status).toBe(400);
    expect(payloadOf(noJs)).toEqual({ error: "Interest is mutual now, so it cannot be undone." });

    // Both rows carry the person token: the candidate's interested and the
    // employer's offered — no third row landed.
    expect(await pairKinds(session.subjectToken, jobId)).toEqual(["interested", "offered"]);
    const rows = await t.db.select().from(interests).where(eq(interests.jobId, jobId));
    expect(
      resolveInterestState(
        rows.map((row) => ({
          id: row.id,
          direction: row.direction,
          kind: row.kind as InterestKind,
          personToken: row.personToken,
          jobId: row.jobId,
          occurredAt: row.occurredAt,
          createdAt: row.createdAt,
        })),
      ).mutual,
    ).toBe(true);
  });

  it("rejects new kinds other than withdrawn, including not_interested, with a typed 400", async () => {
    const session = await signedInCandidate();
    const jobId = await seedPublishedJob();

    const refused = await postInterest(session.cookie, jobId, "not_interested");
    expect((refused as { init?: { status?: number } }).init?.status).toBe(400);
    expect(await pairKinds(session.subjectToken, jobId)).toEqual([]);
  });
});

const readJob = (cookie: string, jobId: string) => {
  const request = new Request(`http://localhost/search/${jobId}`, { headers: { cookie } });
  return runWithI18n(request, { jobId }, (context) =>
    loader({ request, params: { jobId }, context } as never),
  );
};

/** The loader's posting arm — an open seat; the stated face is asserted by its own suite below. */
async function readPosting(cookie: string, jobId: string) {
  const result = await readJob(cookie, jobId);
  if ("face" in result) throw new Error(`expected the posting, got the ${result.face} face`);
  // The panel arm (`_panel=1`) answers `{ realm, view }`, its 404 wrapped by `data()`.
  if ("realm" in result || "type" in result) {
    throw new Error("expected the posting, got the panel answer");
  }
  return result;
}

async function readPanel(cookie: string, jobId: string) {
  const request = new Request(`http://localhost/search/${jobId}?_panel=1`, { headers: { cookie } });
  const result = await runWithI18n(request, { jobId }, (context) =>
    loader({ request, params: { jobId }, context } as never),
  );
  return {
    status: (result as { init?: { status?: number } }).init?.status ?? 200,
    data: payloadOf(result) as { realm: string; view: Record<string, unknown> | null },
  };
}

const privateAssessment = {
  gaps: [],
};

describe("excluded organizations block expressions of interest", () => {
  it("rejects interested for an excluded organization's job with 400 and intent:refusal.refused_organization (AC3)", async () => {
    const session = await signedInCandidate();
    const jobId = await seedPublishedJob();
    await addCandidateRefusal(getDb(), {
      personId: session.personId,
      refusedOrgId: organizationId,
    });

    const refused = await postInterest(session.cookie, jobId, "interested");
    expect((refused as { init?: { status?: number } }).init?.status).toBe(400);
    expect(payloadOf(refused)).toEqual({
      error:
        "This company is on your “Companies you don't match with” list. Remove it from the list to tell them you're interested.",
    });
  });
});

describe("the job page loader skips assessment rows (D-134 (4))", () => {
  it("omits the assessment key even for a saved assessment and leaves both the row and interests unchanged", async () => {
    const owner = await signedInCandidate();
    const other = await signedInCandidate();
    const jobId = await seedPublishedJob();
    await upsertCandidateJobAssessment(
      t.db,
      { organizationId },
      {
        personId: owner.personId,
        jobId,
        payload: privateAssessment,
        inputDigest: "saved-summary",
      },
    );
    const before = await t.db.select().from(candidateJobAssessments);
    expect(before).toHaveLength(1);
    for (const viewer of [owner, other]) {
      const loaded = await readPosting(viewer.cookie, jobId);
      expect(loaded).not.toHaveProperty("assessment");
      // Nothing of the stored payload leaks through another key either.
      const serialized = JSON.stringify(loaded);
      expect(serialized).not.toContain("Private assessment.");
      expect(serialized).not.toContain("posting:excerpt");
    }
    expect(await t.db.select().from(candidateJobAssessments)).toEqual(before);
    expect(await t.db.select().from(interests)).toEqual([]);
  });
  it("refuses unpublished and malformed job ids", async () => {
    const owner = await signedInCandidate();
    const jobId = await seedPublishedJob();
    expect(await readPosting(owner.cookie, jobId)).not.toHaveProperty("assessment");
    await t.db.update(jobs).set({ publishedAt: null }).where(eq(jobs.id, jobId));
    for (const id of [jobId, randomUUID(), "invalid"]) {
      await expect(readJob(owner.cookie, id)).rejects.toMatchObject({ init: { status: 404 } });
    }
  });
  it("requires a candidate session before reading private material", async () => {
    const jobId = await seedPublishedJob();
    await expect(readJob("", jobId)).rejects.toMatchObject({ status: 302 });
  });
});

describe("inactive jobs — candidate view and final check", () => {
  it("returns 200 with closed for filled/closed or paused for on_hold, rejects interest with 400 and intent:refusal.job_not_accepting without writes, allows saved and restores content on reopening", async () => {
    const owner = await signedInCandidate();
    const jobId = await seedPublishedJob("Paused Engineer");
    const [seat] = await t.db
      .insert(requisitions)
      .values({ organizationId, jobId, state: "on_hold" })
      .returning();
    if (seat === undefined) throw new Error("seat insert returned no row");

    // The same UUID can have a different spelling on the request.
    const paused = await readJob(owner.cookie, jobId.toUpperCase());
    expect(paused).toEqual({
      jobId,
      face: "paused",
      metaTitle: expect.stringContaining("Paused Engineer"),
      title: "Paused Engineer",
      organizationName: "matchwire",
    });
    for (const state of ["filled", "closed"] as const) {
      await t.db.update(requisitions).set({ state }).where(eq(requisitions.id, seat.id));
      expect(await readJob(owner.cookie, jobId), state).toMatchObject({ jobId, face: "closed" });
    }

    // The stale tab: the public-time form's interested POST against the closed seat.
    const refused = await postInterest(owner.cookie, jobId, "interested");
    expect((refused as { init?: { status?: number } }).init?.status).toBe(400);
    // The action's copy follows the request's language; this request states none, so the catalog's English.
    expect(payloadOf(refused)).toEqual({ error: "You cannot express interest in this job." });
    expect(await t.db.select().from(interests)).toEqual([]);
    const saved = await postInterest(owner.cookie, jobId, "saved");
    expect(payloadOf(saved)).toEqual({ ok: true, verb: "saved" });
    expect(await t.db.select().from(interests)).toHaveLength(1);

    await t.db.update(requisitions).set({ state: "open" }).where(eq(requisitions.id, seat.id));
    expect(await readPosting(owner.cookie, jobId)).toMatchObject({
      jobId,
      posting: { title: "Paused Engineer" },
    });
    const landed = await postInterest(owner.cookie, jobId, "interested");
    expect(payloadOf(landed)).toEqual({ ok: true, verb: "interested", mutual: false });
  });

  it("unpublished jobs still return 404 without an inactive view", async () => {
    const owner = await signedInCandidate();
    const jobId = await seedPublishedJob();
    await t.db.insert(requisitions).values({ organizationId, jobId, state: "on_hold" });
    await t.db.update(jobs).set({ publishedAt: null }).where(eq(jobs.id, jobId));
    await expect(readJob(owner.cookie, jobId)).rejects.toMatchObject({ init: { status: 404 } });
  });
});

describe("match card panel reads via /search/:jobId?_panel=1", () => {
  it("returns 200 with only body data for candidates, posting deeply equal to the public projection and no raw posting keys, while normal reads retain the body", async () => {
    const owner = await signedInCandidate();
    const jobId = await seedPublishedJob("Panel job");
    const marker = "Review the internal hiring budget";
    await saveJobBrief(t.db, { organizationId }, { jobId, brief: { talkingPoints: marker } });
    const { status, data: panel } = await readPanel(owner.cookie, jobId);
    expect(status).toBe(200);
    const page = await readPosting(owner.cookie, jobId);
    expect(panel).toEqual({
      realm: "candidate",
      view: {
        kind: "match",
        jobId,
        title: "Panel job",
        organizationName: "matchwire",
        posting: publicJobPostingView(page.posting),
        companyIntro: null,
        otherJobs: [],
      },
    });
    // The page's own keys (the viewer's verbs, the standing card, the fit,
    // the frame) and the posting's bookkeeping never ride the panel wire.
    for (const key of ["mine", "mutual", "standing", "fit", "frameProfile", "candidacy", "from"]) {
      expect(panel.view).not.toHaveProperty(key);
    }
    expect(panel.view?.posting).not.toHaveProperty("schemaVersion");
    expect(panel.view?.posting).not.toHaveProperty("occupations");
    expect(page.posting.title).toBe("Panel job");
    expect(JSON.stringify({ page, panel })).not.toContain(marker);
  });

  it("returns 200 with the D-084 inactive view, paused for on_hold and closed for filled/closed", async () => {
    const owner = await signedInCandidate();
    const jobId = await seedPublishedJob("Paused job");
    const [seat] = await t.db
      .insert(requisitions)
      .values({ organizationId, jobId, state: "on_hold" })
      .returning();
    if (seat === undefined) throw new Error("seat insert returned no row");
    const paused = await readPanel(owner.cookie, jobId);
    expect(paused.status).toBe(200);
    expect(paused.data).toEqual({
      realm: "candidate",
      view: {
        kind: "match-face",
        face: "paused",
        title: "Paused job",
        organizationName: "matchwire",
      },
    });
    for (const state of ["filled", "closed"] as const) {
      await t.db.update(requisitions).set({ state }).where(eq(requisitions.id, seat.id));
      const closed = await readPanel(owner.cookie, jobId);
      expect(closed.status, state).toBe(200);
      expect(closed.data.view, state).toMatchObject({ kind: "match-face", face: "closed" });
    }
  });

  it("returns the same 404 with view: null without throwing for unpublished, missing or invalid IDs", async () => {
    const owner = await signedInCandidate();
    const jobId = await seedPublishedJob();
    await t.db.update(jobs).set({ publishedAt: null }).where(eq(jobs.id, jobId));
    for (const id of [jobId, randomUUID(), "invalid"]) {
      const missing = await readPanel(owner.cookie, id);
      expect(missing.status, id).toBe(404);
      expect(missing.data, id).toEqual({ realm: "candidate", view: null });
    }
  });

  it("redirects with 302 before reading without a candidate session", async () => {
    const jobId = await seedPublishedJob();
    await expect(readPanel("", jobId)).rejects.toMatchObject({ status: 302 });
  });
});

describe("interest shown again after the person withdrew from a selection", () => {
  afterEach(async () => {
    await restoreCommunityEdition();
  });

  async function seedMutual() {
    const session = await signedInCandidate();
    const staffMember = first(
      await t.db
        .insert(persons)
        .values({
          name: "Hana Recruiter",
          resume: { schemaVersion: CANDIDATE_PROFILE_VERSION, basics: { name: "Hana Recruiter" } },
        })
        .returning(),
    );
    const jobId = await seedPublishedJob();
    await postInterest(session.cookie, jobId, "interested");
    await recordInterest(
      t.db,
      { organizationId },
      {
        actorToken: staffMember.subjectToken,
        direction: "job_to_person",
        kind: "offered",
        personToken: session.subjectToken,
        jobId,
      },
    );
    return { ...session, jobId };
  }
  const end = (side: "candidate" | "staff", personId: string, jobId: string) =>
    endSelection(t.db, side === "candidate" ? { side, personId } : { side, organizationId }, {
      seat: { kind: "job", jobId, personId },
    });

  it("offers the act after the withdrawal alone, and the press closes it until the next one", async () => {
    const { cookie, personId, jobId } = await seedMutual();
    await setInterestNoteDraft(t.db, { personId, jobId, body: "The draft of the first interest" });
    expect(await readPosting(cookie, jobId)).toMatchObject({ mutual: true, canRenew: false });

    await end("candidate", personId, jobId);
    const withdrawn = await readPosting(cookie, jobId);
    expect(withdrawn).toMatchObject({
      mine: { strong: "interested" },
      mutual: true,
      canRenew: true,
      candidacy: { state: "withdrawn" },
      outreachDraft: null,
    });
    expect(withdrawn.interestPreview).toBeDefined();
    expect(withdrawn.threadId).not.toBeNull();

    expect(payloadOf(await postInterest(cookie, jobId, "interested"))).toEqual({
      ok: true,
      verb: "interested",
      mutual: true,
      renewed: true,
    });
    expect(await readPosting(cookie, jobId)).toMatchObject({
      mutual: true,
      canRenew: false,
      threadId: withdrawn.threadId,
    });
    expect(payloadOf(await postInterest(cookie, jobId, "interested"))).toEqual({
      ok: true,
      verb: "interested",
      mutual: true,
    });

    await end("staff", personId, jobId);
    expect(await readPosting(cookie, jobId)).toMatchObject({
      canRenew: false,
      candidacy: { state: "declined" },
    });
  });

  it("keeps the posting open to that person while the edition stops new interest, and not to another", async () => {
    const { cookie, personId, jobId } = await seedMutual();
    const other = await signedInCandidate();
    await loadPausedOrganizations((id) => id === organizationId);
    expect(await readJob(cookie, jobId)).toMatchObject({ face: "paused" });
    await end("candidate", personId, jobId);
    expect((await readPosting(cookie, jobId)).canRenew).toBe(true);
    expect(await readJob(other.cookie, jobId)).toMatchObject({ face: "paused" });
    // A withdrawal from a job that never had mutual interest gives no exception.
    const { candidacy } = await openCandidacyForTest(t.db, { personId: other.personId, jobId });
    await t.db
      .update(candidacies)
      .set({ state: "withdrawn" })
      .where(eq(candidacies.id, candidacy.id));
    expect(await readJob(other.cookie, jobId)).toMatchObject({ face: "paused" });
    expect(payloadOf(await postInterest(cookie, jobId, "interested"))).toMatchObject({
      renewed: true,
    });
    // The confirmation and the chat link stay on the page that was pressed.
    expect((await readPosting(cookie, jobId)).canRenew).toBe(false);

    // The job's own stop comes first.
    await end("candidate", personId, jobId);
    await t.db.update(requisitions).set({ state: "on_hold" }).where(eq(requisitions.jobId, jobId));
    expect(await readJob(cookie, jobId)).toMatchObject({ face: "paused" });
  });
});

describe("candidate view at zero organization credits — paused jobs and rejected interest", () => {
  afterEach(async () => {
    await restoreCommunityEdition();
  });

  it("returns 200 paused as for on_hold when an open job has zero credits, rejects interest with 400 and job_not_accepting without writes, allows saved and restores content when credits return", async () => {
    const owner = await signedInCandidate();
    const jobId = await seedPublishedJob("Paused Engineer");
    const [seat] = await t.db
      .insert(requisitions)
      .values({ organizationId, jobId, state: "on_hold" })
      .returning();
    if (seat === undefined) throw new Error("seat insert returned no row");
    const onHold = await readJob(owner.cookie, jobId);
    await t.db.update(requisitions).set({ state: "open" }).where(eq(requisitions.id, seat.id));

    const { asked } = await loadPausedOrganizations((id) => id === organizationId);
    const atZero = await readJob(owner.cookie, jobId);
    expect(atZero).toEqual(onHold);
    expect(atZero).toMatchObject({ face: "paused", title: "Paused Engineer" });
    expect(asked).toEqual([organizationId]);

    const refused = await postInterest(owner.cookie, jobId, "interested");
    expect((refused as { init?: { status?: number } }).init?.status).toBe(400);
    expect(payloadOf(refused)).toEqual({ error: "You cannot express interest in this job." });
    expect(await t.db.select().from(interests)).toEqual([]);
    const saved = await postInterest(owner.cookie, jobId, "saved");
    expect(payloadOf(saved)).toEqual({ ok: true, verb: "saved" });
    expect(await t.db.select().from(interests)).toHaveLength(1);

    // The stopped recruitment keeps its own face ahead of the organization.
    for (const state of ["filled", "closed"] as const) {
      await t.db.update(requisitions).set({ state }).where(eq(requisitions.id, seat.id));
      expect(await readJob(owner.cookie, jobId), state).toMatchObject({ face: "closed" });
    }
    await t.db.update(requisitions).set({ state: "open" }).where(eq(requisitions.id, seat.id));

    await loadPausedOrganizations(() => false);
    expect((await readPosting(owner.cookie, jobId)).posting.title).toBe("Paused Engineer");
    const landed = await postInterest(owner.cookie, jobId, "interested");
    expect(payloadOf(landed)).toEqual({ ok: true, verb: "interested", mutual: false });
  });

  it("pauses only one job on the page and panel and rechecks a stale application", async () => {
    const { cookie } = await signedInCandidate();
    const stopped = await seedPublishedJob("Old");
    const open = await seedPublishedJob("New");
    expect((await readPosting(cookie, stopped)).posting.title).toBe("Old");
    await loadPausedOrganizations(() => false, [stopped]);
    expect(await readJob(cookie, stopped)).toMatchObject({ face: "paused" });
    expect((await readPanel(cookie, stopped)).data.view).toMatchObject({
      kind: "match-face",
      face: "paused",
    });
    const refused = await postInterest(cookie, stopped, "interested");
    expect((refused as { init?: { status?: number } }).init?.status).toBe(400);
    expect(payloadOf(refused)).toEqual({ error: "You cannot express interest in this job." });
    expect(await t.db.select().from(interests)).toEqual([]);
    const sibling = await readPosting(cookie, open);
    expect(sibling.posting.title).toBe("New");
    expect(sibling.otherJobs).toEqual([]);
    expect((await readPanel(cookie, open)).data.view).toMatchObject({
      kind: "match",
      otherJobs: [],
    });
    expect(payloadOf(await postInterest(cookie, stopped, "saved"))).toEqual({
      ok: true,
      verb: "saved",
    });
    await restoreCommunityEdition();
    expect((await readPosting(cookie, stopped)).mine).toMatchObject({ weak: "saved" });
    expect((await readPosting(cookie, open)).otherJobs.map((row) => row.jobId)).toEqual([stopped]);
  });

  it("unpublished jobs still return 404 even at zero credits", async () => {
    const owner = await signedInCandidate();
    const jobId = await seedPublishedJob();
    await t.db.update(jobs).set({ publishedAt: null }).where(eq(jobs.id, jobId));
    const { asked } = await loadPausedOrganizations(() => true);
    await expect(readJob(owner.cookie, jobId)).rejects.toMatchObject({ init: { status: 404 } });
    expect(asked).toEqual([]);
  });
});

describe("matched job actions — interest with a note, passing and both undo actions", () => {
  const postAction = async (cookie: string, jobId: string, fields: Record<string, string>) => {
    const url = `http://localhost/search/${jobId}`;
    const make = () =>
      new Request(url, {
        method: "POST",
        body: new URLSearchParams(fields),
        headers: { cookie, "content-type": "application/x-www-form-urlencoded" },
      });
    return runWithI18n(make(), { jobId }, (context) =>
      action({ request: make(), params: { jobId }, context } as never),
    );
  };
  const cardRows = async (personId: string) =>
    await t.db
      .select({ answer: matchCards.answer, answeredAt: matchCards.answeredAt })
      .from(matchCards)
      .where(eq(matchCards.personId, personId));

  it("saves the interest note and closes the card, then undo-interest appends withdrawn and restores the open card on the next read", async () => {
    const session = await signedInCandidate();
    const jobId = await seedPublishedJob();
    await t.db
      .insert(matchCards)
      .values({ personId: session.personId, jobId, organizationId, round: 1, position: 0 });
    const loaded = payloadOf(await readJob(session.cookie, jobId)) as {
      standing: { draft: string | null } | null;
    };
    expect(loaded.standing).toEqual({ draft: null, origin: "round", proposalOfferedAt: null });

    const interested = payloadOf(
      await postAction(session.cookie, jobId, {
        _action: "record-interest",
        kind: "interested",
        note: "  I am interested in your infrastructure renewal.  ",
      }),
    );
    expect(interested).toMatchObject({ ok: true, verb: "interested" });
    const rows = await t.db.select().from(interests).where(eq(interests.jobId, jobId));
    expect(rows.map((row) => [row.kind, row.note])).toEqual([
      ["interested", "I am interested in your infrastructure renewal."],
    ]);
    expect(await cardRows(session.personId)).toMatchObject([{ answer: "interested" }]);
    const answered = payloadOf(await readJob(session.cookie, jobId)) as {
      standing: unknown;
      note: string | null;
      mine: { strong?: string };
    };
    expect(answered.standing).toBeNull();
    expect(answered.note).toBe("I am interested in your infrastructure renewal.");
    expect(answered.mine.strong).toBe("interested");

    const undone = payloadOf(await postAction(session.cookie, jobId, { _action: "undo-interest" }));
    expect(undone).toMatchObject({ ok: true, verb: "withdrawn" });
    expect(await pairKinds(session.subjectToken, jobId)).toEqual(["interested", "withdrawn"]);
    expect(
      (await cardRows(session.personId)).filter((row) => row.answeredAt === null),
    ).toHaveLength(1);
    const back = payloadOf(await readJob(session.cookie, jobId)) as { standing: unknown };
    expect(back.standing).toEqual({ draft: null, origin: "round", proposalOfferedAt: null });
  });

  it("a proposal without a card row appears open, a final pass hides it, a new proposal restores it and interest makes the match mutual", async () => {
    const session = await signedInCandidate();
    const jobId = await seedPublishedJob();
    const propose = async () => {
      await seedEngineExposure(
        t.db,
        { organizationId },
        { personToken: session.subjectToken, jobId },
      );
      await recordInterest(
        t.db,
        { organizationId },
        {
          actorToken: randomUUID(),
          direction: "job_to_person",
          kind: "offered",
          personToken: session.subjectToken,
          jobId,
        },
      );
    };
    type Standing = { standing: { origin: string; proposalOfferedAt: Date | null } | null };
    expect((payloadOf(await readJob(session.cookie, jobId)) as Standing).standing).toBeNull();
    await propose();
    const own = { personId: session.personId, actorPersonId: session.personId };
    const material = first(
      await createImportSources(t.db, {
        personId: session.personId,
        sources: [{ kind: "file_document", ref: "imports/test/resume.pdf", label: "CV" }],
      }),
    );
    await setMaterialDisclosurePolicy(t.db, {
      ...own,
      materialId: material.id,
      policy: "on_match",
    });
    await setDisclosurePolicy(t.db, {
      ...own,
      subject: "email",
      policy: "on_match",
    });
    const posting = await readPosting(session.cookie, jobId);
    expect(posting.interestPreview).toEqual({
      name: "opens",
      email: "opens",
      phone: "unavailable",
      documents: [{ materialId: material.id, label: "CV", access: "opens" }],
    });
    const proposed = posting.standing;
    expect(proposed).toMatchObject({ draft: null, origin: "proposal" });
    expect(proposed?.proposalOfferedAt).toBeInstanceOf(Date);

    const passed = payloadOf(await postAction(session.cookie, jobId, { _action: "pass-match" }));
    expect(passed).toEqual({ ok: true, verb: "passed", final: true });
    expect(await pairKinds(session.subjectToken, jobId)).toEqual(["offered", "passed"]);
    expect(await cardRows(session.personId)).toEqual([]);
    expect((payloadOf(await readJob(session.cookie, jobId)) as Standing).standing).toBeNull();

    await grantConsent(t.db, {
      ...own,
      granteeOrganizationId: organizationId,
      level: "anonymous",
    });
    await propose();
    const again = await readPosting(session.cookie, jobId);
    expect(again.standing?.origin).toBe("proposal");
    const hidden = {
      name: "private",
      email: "opens",
      phone: "unavailable",
      documents: [{ materialId: material.id, label: "CV", access: "private" }],
    };
    expect(again.interestPreview).toEqual(hidden);
    const interested = payloadOf(
      await postAction(session.cookie, jobId, {
        _action: "record-interest",
        kind: "interested",
        note: "I am interested in your infrastructure renewal.",
      }),
    );
    expect(interested).toMatchObject({ ok: true, verb: "interested", mutual: true });
    const after = payloadOf(await readJob(session.cookie, jobId)) as Standing & {
      mutual: boolean;
    };
    expect(after.standing).toBeNull();
    expect(after.mutual).toBe(true);
    const pair = { personId: session.personId, organizationId };
    expect(await readIdentityRecordForPair(t.db, pair)).toBe("anonymous");
    expect(await getSharedContactsForOrganization(t.db, pair)).toEqual({
      email: expect.any(String),
      phone: null,
    });
    expect(await getMaterialPrivacySummaryForPerson(t.db, session.personId)).toMatchObject([
      { materialId: material.id, openOrganizationCount: 0 },
    ]);
    const other = first(await t.db.insert(organizations).values({ name: "Other" }).returning()).id;
    const otherJob = await seedPublishedJob("Another job", other);
    const sameJob = await seedPublishedJob("Same company");
    expect((await readPosting(session.cookie, sameJob)).interestPreview).toEqual({
      ...hidden,
      email: "open",
    });
    expect((await readPosting(session.cookie, otherJob)).interestPreview).toEqual(
      posting.interestPreview,
    );
  });

  it("undo outside the toast sets mine.strong to withdrawn on the next read and restores the primary button after interest", async () => {
    const session = await signedInCandidate();
    const jobId = await seedPublishedJob();
    await postInterest(session.cookie, jobId, "interested");
    const standing = payloadOf(await readJob(session.cookie, jobId)) as {
      mine: { strong?: string };
    };
    expect(standing.mine.strong).toBe("interested");
    const undone = payloadOf(await postAction(session.cookie, jobId, { _action: "undo-interest" }));
    expect(undone).toMatchObject({ ok: true, verb: "withdrawn" });
    const after = payloadOf(await readJob(session.cookie, jobId)) as {
      mine: { strong?: string };
      standing: unknown;
    };
    expect(after.mine.strong).toBe("withdrawn");
    expect(after.standing).toBeNull();
    expect(await pairKinds(session.subjectToken, jobId)).toEqual(["interested", "withdrawn"]);
  });

  it("rejects pass-match and undo-pass with no_open_card for jobs without a card", async () => {
    const session = await signedInCandidate();
    const jobId = await seedPublishedJob();
    const passed = await postAction(session.cookie, jobId, { _action: "pass-match" });
    expect((passed as { init?: { status?: number } }).init?.status).toBe(400);
    const reopened = await postAction(session.cookie, jobId, { _action: "undo-pass" });
    expect((reopened as { init?: { status?: number } }).init?.status).toBe(400);
    expect(await cardRows(session.personId)).toEqual([]);
  });

  it("on a passed job, undo-interest appends withdrawn without reopening the card and undo-pass reopens it", async () => {
    const session = await signedInCandidate();
    const jobId = await seedPublishedJob();
    await t.db
      .insert(matchCards)
      .values({ personId: session.personId, jobId, organizationId, round: 1, position: 0 });
    expect(
      payloadOf(await postAction(session.cookie, jobId, { _action: "pass-match" })),
    ).toMatchObject({ ok: true, verb: "passed" });
    await postInterest(session.cookie, jobId, "interested");
    const undone = payloadOf(await postAction(session.cookie, jobId, { _action: "undo-interest" }));
    expect(undone).toMatchObject({ ok: true, verb: "withdrawn" });
    expect(await pairKinds(session.subjectToken, jobId)).toEqual(["interested", "withdrawn"]);
    expect(await cardRows(session.personId)).toMatchObject([{ answer: "passed" }]);
    const reopened = payloadOf(await postAction(session.cookie, jobId, { _action: "undo-pass" }));
    expect(reopened).toMatchObject({ ok: true, verb: "reopened" });
    expect(
      (await cardRows(session.personId)).filter((row) => row.answeredAt === null),
    ).toHaveLength(1);
  });

  it("pass-match writes only the card response without adding interests and undo-pass appends an open row", async () => {
    const session = await signedInCandidate();
    const jobId = await seedPublishedJob();
    await t.db
      .insert(matchCards)
      .values({ personId: session.personId, jobId, organizationId, round: 1, position: 0 });
    const passed = payloadOf(await postAction(session.cookie, jobId, { _action: "pass-match" }));
    expect(passed).toMatchObject({ ok: true, verb: "passed" });
    expect(await cardRows(session.personId)).toMatchObject([{ answer: "passed" }]);
    expect(await pairKinds(session.subjectToken, jobId)).toEqual([]);
    const reopened = payloadOf(await postAction(session.cookie, jobId, { _action: "undo-pass" }));
    expect(reopened).toMatchObject({ ok: true, verb: "reopened" });
    expect(
      (await cardRows(session.personId)).filter((row) => row.answeredAt === null),
    ).toHaveLength(1);
    expect(await pairKinds(session.subjectToken, jobId)).toEqual([]);
  });
});

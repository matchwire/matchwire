import { randomUUID } from "node:crypto";
import {
  closeDb,
  jobs,
  openThread,
  organizations,
  orgMemberships,
  persons,
  postMessage,
  recordConversationAskedFacts,
  saveCandidateProfileSections,
  suggestionDismissals,
  upsertCandidateJobAssessment,
} from "@matchwire/db";
import { createTestDb, first, type TestDb, truncateAll } from "@matchwire/db/testing";
import {
  type CandidateProfile,
  OPEN_THREAD_INPUT_VERSION,
  POST_MESSAGE_INPUT_VERSION,
  CANDIDATE_PROFILE_VERSION,
} from "@matchwire/schema";
import { eq, sql } from "drizzle-orm";
import { RouterContextProvider } from "react-router";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { signUpCandidate } from "../auth/candidate-actions.server";
import { i18nextMiddleware } from "../i18n/i18next.server";
import { action, loader } from "./decision-detail";
import { JOB_POSTING_VERSION } from "@matchwire/schema";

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
    await t.db.insert(organizations).values({ name: "Acme Ltd." }).returning(),
  ).id;
});

function cookieOf(headers: Headers): string {
  return headers
    .getSetCookie()
    .map((line) => line.split(";")[0])
    .join("; ");
}

async function candidateSession(): Promise<{ cookie: string; personId: string }> {
  const email = `cand-${randomUUID()}@example.com`;
  const result = await signUpCandidate(new Request("http://localhost/signin"), {
    email,
    password: "correct horse battery",
  });
  if (!result.ok) throw new Error("candidate sign-up failed");
  const [person] = await t.db
    .select({ id: persons.id })
    .from(persons)
    .where(eq(persons.email, email));
  if (person === undefined) throw new Error("person missing after sign-up");
  return { cookie: cookieOf(result.headers), personId: person.id };
}

/**
 * The agent's own assessment of a published posting: the empty skills slot
 * (`skills`), or a listed skill's missing level (`proficiency:typescript`) —
 * each the source of one standing fact.
 */
async function seedSource(
  personId: string,
  source: "skills_gap" | "proficiency",
): Promise<{ jobId: string }> {
  const jobId = first(
    await t.db
      .insert(jobs)
      .values({
        organizationId,
        title: "Founding Engineer",
        posting: {
          schemaVersion: JOB_POSTING_VERSION,
          title: "Founding Engineer",
          description: "Build the marketplace.",
          hiringOrganization: { name: "Acme Ltd." },
        } as never,
        publishedAt: new Date(),
      })
      .returning(),
  ).id;
  await upsertCandidateJobAssessment(
    t.db,
    { organizationId },
    {
      personId,
      jobId,
      payload: {
        gaps: source === "skills_gap" ? ["skills"] : [],
        ...(source === "proficiency"
          ? {
              unanswered: [
                {
                  kind: "requirement" as const,
                  axis: "skill_proficiency" as const,
                  name: "TypeScript",
                  sectionId: "proficiency" as const,
                },
              ],
            }
          : {}),
      },
      inputDigest: `digest-${jobId}`,
      generatedAt: new Date(Date.now() - 10 * 24 * 60 * 60 * 1000),
    },
  );
  return { jobId };
}

/**
 * A chat with the company in which its side asked for the person's
 * self-introduction, and the ask was recorded — the source of the one fact
 * whose face names who asked (`basics`, while the self-introduction is blank).
 */
async function seedAskedSelfIntroduction(personId: string): Promise<{ threadId: string }> {
  const employer = first(
    await t.db
      .insert(persons)
      .values({
        name: "Hana Recruiter",
        resume: { schemaVersion: CANDIDATE_PROFILE_VERSION, basics: { name: "Hana Recruiter" } },
      })
      .returning(),
  );
  await t.db
    .insert(orgMemberships)
    .values({ organizationId, personId: employer.id, role: "admin" });
  const thread = await openThread(t.db, {
    schemaVersion: OPEN_THREAD_INPUT_VERSION,
    organizationId,
    participants: [
      { personId, role: "candidate" },
      { personId: employer.id, role: "employer" },
    ],
  });
  const posted = await postMessage(
    t.db,
    {
      schemaVersion: POST_MESSAGE_INPUT_VERSION,
      threadId: thread.id,
      senderPersonId: employer.id,
      body: "Could you introduce yourself briefly?",
    },
    "employer",
  );
  await recordConversationAskedFacts(t.db, {
    threadId: thread.id,
    personId,
    asked: [{ messageId: posted.message.id, sectionId: "basics" }],
    recordedAt: new Date(),
  });
  return { threadId: thread.id };
}

/** Run the seat's loader as the router would (the ref arrives DECODED, as the router hands params over). */
async function runLoader(cookie: string, ref: string): Promise<unknown> {
  const request = new Request(
    `http://localhost/decisions/fact/${encodeURIComponent(ref)}?_panel=1`,
    { headers: { cookie } },
  );
  const context = new RouterContextProvider();
  let result: unknown;
  await i18nextMiddleware({ request, context, params: {} } as never, async () => {
    result = await loader({ request, context, params: { kind: "fact", ref } } as never);
    return new Response(null);
  });
  return result;
}

/** Run the seat's action as the router would. */
async function runAction(
  cookie: string,
  ref: string,
  fields: Record<string, string>,
): Promise<unknown> {
  const form = new FormData();
  for (const [key, value] of Object.entries(fields)) form.set(key, value);
  const request = new Request(`http://localhost/decisions/fact/${encodeURIComponent(ref)}`, {
    method: "POST",
    body: form,
    headers: { cookie },
  });
  const context = new RouterContextProvider();
  let result: unknown;
  await i18nextMiddleware({ request, context, params: {} } as never, async () => {
    result = await action({ request, context, params: { kind: "fact", ref } } as never);
    return new Response(null);
  });
  return result;
}

interface FactView {
  kind: string;
  decision: { ref: string; suggestion: { ruleKey: string; sourceRef: string } };
  sourceNames: Record<string, { title?: string; companyName: string }>;
  hasWorkEntry: boolean;
  hasSummaryDraft: boolean;
}
/** A 200 answers the loader shape bare; a 404 arrives wrapped by `data()` with its init. */
const viewOf = (result: unknown): FactView | null => {
  const wrapped = result as { view?: FactView | null; data?: { view?: FactView | null } };
  return wrapped.data !== undefined ? (wrapped.data.view ?? null) : (wrapped.view ?? null);
};
const statusOf = (result: unknown): number | undefined =>
  (result as { init?: { status?: number } }).init?.status;

async function dismissalRows(personId: string) {
  return await t.db
    .select({
      ruleKey: suggestionDismissals.ruleKey,
      sourceRef: suggestionDismissals.sourceRef,
      kind: suggestionDismissals.kind,
    })
    .from(suggestionDismissals)
    .where(eq(suggestionDismissals.personId, personId));
}

/** The stored resume, re-read straight from `persons` (the choke's own row). */
async function resumeOf(personId: string): Promise<CandidateProfile> {
  const [row] = await t.db
    .select({ resume: persons.resume })
    .from(persons)
    .where(eq(persons.id, personId));
  return row?.resume as CandidateProfile;
}

async function profileVersionCount(personId: string): Promise<number> {
  const result = await t.db.execute(
    sql`SELECT count(*) AS count FROM profile_versions WHERE person_id = ${personId}`,
  );
  return Number(result.rows[0]?.count);
}

describe("fact seat loader (AC6)", () => {
  it("a standing fact answers 200 with the lifted decision, the source names and the answer material", async () => {
    const { cookie, personId } = await candidateSession();
    const { jobId } = await seedSource(personId, "skills_gap");

    const view = viewOf(await runLoader(cookie, "skills"));
    expect(view?.kind).toBe("fact");
    expect(view?.decision.ref).toBe("skills");
    expect(view?.decision.suggestion).toMatchObject({
      ruleKey: "skills_empty",
      sourceRef: "skills",
    });
    expect(view?.sourceNames[jobId]).toEqual({
      title: "Founding Engineer",
      companyName: "Acme Ltd.",
    });
    expect(view?.hasWorkEntry).toBe(false);
    expect(view?.hasSummaryDraft).toBe(false);
  });

  it("a ref with a colon and mixed case arrives decoded and resolves the proficiency fact", async () => {
    const { cookie, personId } = await candidateSession();
    const resume = await resumeOf(personId);
    await t.db
      .update(persons)
      .set({ resume: { ...resume, skills: [{ name: "TypeScript" }] } as CandidateProfile })
      .where(eq(persons.id, personId));
    await seedSource(personId, "proficiency");

    const view = viewOf(await runLoader(cookie, "proficiency:typescript"));
    expect(view?.kind).toBe("fact");
    expect(view?.decision.suggestion.ruleKey).toBe("skill_proficiency_missing");
  });

  it("a fact that does not stand, a token no fact spells, an empty ref and an over-long ref answer the same 404", async () => {
    const { cookie, personId } = await candidateSession();
    await seedSource(personId, "skills_gap");
    for (const ref of ["desiredSalary", "not-a-fact", "", "x".repeat(129)]) {
      const result = await runLoader(cookie, ref);
      expect(statusOf(result), ref).toBe(404);
      expect(viewOf(result), ref).toBeNull();
    }
  });
});

describe("fact actions for absent and deferred answers (AC6)", () => {
  it("fact-none appends one answer row and acks; the fact leaves the seat on the next read", async () => {
    const { cookie, personId } = await candidateSession();
    await seedSource(personId, "skills_gap");

    const ok = await runAction(cookie, "skills", {
      _action: "fact-none",
      ruleKey: "skills_empty",
      sourceRef: "skills",
    });
    expect(ok).toEqual({ ok: true });
    expect(await dismissalRows(personId)).toEqual([
      { ruleKey: "skills_empty", sourceRef: "skills", kind: "none" },
    ]);
    expect(statusOf(await runLoader(cookie, "skills"))).toBe(404);
  });

  it("fact-later appends a later row, and the widest legal fact identifier is accepted", async () => {
    const { cookie, personId } = await candidateSession();
    const sourceRef = `proficiency:${"x".repeat(80)}`;
    const ok = await runAction(cookie, sourceRef, {
      _action: "fact-later",
      ruleKey: "skill_proficiency_missing",
      sourceRef,
    });
    expect(ok).toEqual({ ok: true });
    expect(await dismissalRows(personId)).toEqual([
      { ruleKey: "skill_proficiency_missing", sourceRef, kind: "later" },
    ]);
  });

  it("refuses with 400 and zero writes: an unknown _action, a ruleKey outside the vocabulary, and a sourceRef that names another seat", async () => {
    const { cookie, personId } = await candidateSession();
    const attempts: Record<string, string>[] = [
      { _action: "dismiss-suggestion", ruleKey: "skills_empty", sourceRef: "skills" },
      { _action: "fact-none", ruleKey: "not-a-rule", sourceRef: "skills" },
      { _action: "fact-none", ruleKey: "skills_empty", sourceRef: "desiredSalary" },
      { _action: "fact-none", ruleKey: "skills_empty" },
    ];
    for (const fields of attempts) {
      expect(statusOf(await runAction(cookie, "skills", fields)), JSON.stringify(fields)).toBe(400);
    }
    expect(await dismissalRows(personId)).toEqual([]);
  });
});

describe("fact action for entering an answer inline (AC6)", () => {
  it("basics: a company asked for the self-introduction — the seat names the chat's company, and the appended line lands through the profile choke, which records the settled fact as written", async () => {
    const { cookie, personId } = await candidateSession();
    // A stored name lets the append succeed independently of sign-up defaults.
    await saveCandidateProfileSections(t.db, {
      personId,
      sections: { basics: { name: "Taro Candidate" } },
      expectedVersion: 1,
    });
    const { threadId } = await seedAskedSelfIntroduction(personId);
    const view = viewOf(await runLoader(cookie, "basics"));
    expect(view?.decision.ref).toBe("basics");
    expect(view?.decision.suggestion).toMatchObject({
      ruleKey: "question_unanswered",
      sourceRef: "basics",
    });
    // The company's name comes from the CHAT — this one has no job at all.
    expect(view?.sourceNames[threadId]).toEqual({ companyName: "Acme Ltd." });

    const ok = await runAction(cookie, "basics", {
      _action: "fact-append",
      section: "basics",
      text: "Can negotiate in English",
    });
    expect(ok).toEqual({ ok: true });
    expect((await resumeOf(personId)).basics.summary).toBe("Can negotiate in English");
    expect(await profileVersionCount(personId)).toBe(3);
    // ONE `written` row, from the profile save's one path — the seat writes none of its own. It is
    // not an answer the person gave: no `none`, no `later`.
    expect(await dismissalRows(personId)).toEqual([
      { ruleKey: "question_unanswered", sourceRef: "basics", kind: "written" },
    ]);
    // The section is no longer empty: the seat is gone.
    expect(viewOf(await runLoader(cookie, "basics"))).toBeNull();
  });

  it("work: appends to work[0].summary with a newline; a nameless basics append lands; empty, over-long, unknown-section and entryless-work lines are 400 with zero writes", async () => {
    const { cookie, personId } = await candidateSession();
    await saveCandidateProfileSections(t.db, {
      personId,
      sections: {
        work: [
          {
            name: "Acme Ltd.",
            position: "Engineer",
            summary: "Previous achievement",
            provenance: "provided",
          },
        ],
        mobility: "actively_looking",
      },
      expectedVersion: 1,
    });
    const ok = await runAction(cookie, "skills", {
      _action: "fact-append",
      section: "work",
      text: "New EM role",
    });
    expect(ok).toEqual({ ok: true });
    expect((await resumeOf(personId)).work?.[0]?.summary).toBe("Previous achievement\nNew EM role");

    // The sign-up profile has no name: the append re-sends the
    // stored basics with the line added, and with no stored name there is
    // nothing to erase, so it lands.
    const nameless = await runAction(cookie, "skills", {
      _action: "fact-append",
      section: "basics",
      text: "Can negotiate in English",
    });
    expect(nameless).toEqual({ ok: true });
    expect((await resumeOf(personId)).basics).toEqual({ summary: "Can negotiate in English" });

    const versionsBefore = await profileVersionCount(personId);

    const dismissalsBefore = await dismissalRows(personId);
    // The empty line, the ceiling, the unknown section.
    const append = (fields: Record<string, string>) =>
      runAction(cookie, "skills", { _action: "fact-append", ...fields });
    expect(statusOf(await append({ section: "basics", text: "" }))).toBe(400);
    expect(statusOf(await append({ section: "basics", text: "a".repeat(201) }))).toBe(400);
    expect(statusOf(await append({ section: "skills", text: "TypeScript" }))).toBe(400);
    expect(await profileVersionCount(personId)).toBe(versionsBefore);
    expect(await dismissalRows(personId)).toEqual(dismissalsBefore);

    const { personId: other, cookie: otherCookie } = await candidateSession();
    // A forged work append with no destination entry is refused even though the form never renders.
    expect(
      statusOf(
        await runAction(otherCookie, "skills", {
          _action: "fact-append",
          section: "work",
          text: "x",
        }),
      ),
    ).toBe(400);
    expect(await profileVersionCount(other)).toBe(1);
    expect(await dismissalRows(other)).toEqual([]);
    // The line that landed settled no standing fact (a work line does not fill the skills
    // section), so nothing was recorded as written; every refusal left the table alone too.
    expect(await dismissalRows(personId)).toEqual([]);
  });
});

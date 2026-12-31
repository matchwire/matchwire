import {
  ASSESSMENT_RUN_LOCALE,
  closeDb,
  jobs,
  llmSpendLedger,
  matchCards,
  organizations,
  type Person,
  persons,
  setDraftingInstruction,
} from "@matchwire/db";
import { createTestDb, first, type TestDb, truncateAll } from "@matchwire/db/testing";
import {
  type CandidateProfile,
  DEFAULT_DRAFTING_INSTRUCTIONS,
  type JobPosting,
  CANDIDATE_PROFILE_VERSION,
  JOB_POSTING_VERSION,
} from "@matchwire/schema";
import { eq } from "drizzle-orm";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import {
  MATCH_NOTE_DRAFT_CARDS_PER_RUN,
  MATCH_NOTE_DRAFT_LANE,
  runMatchNoteDraft,
} from "./match-note-draft";

const NOW = new Date("2026-09-17T03:00:00Z"); // clock-free: runMatchNoteDraft receives now: () => NOW for the active card cutoff
const ONBOARDED = new Date("2026-08-01T00:00:00Z");

let t: TestDb;
let savedDatabaseUrl: string | undefined;

beforeAll(async () => {
  t = await createTestDb();
  savedDatabaseUrl = process.env.DATABASE_URL;
  process.env.DATABASE_URL = t.url;
  await closeDb();
});
afterAll(async () => {
  if (savedDatabaseUrl === undefined) delete process.env.DATABASE_URL;
  else process.env.DATABASE_URL = savedDatabaseUrl;
  await closeDb();
  await t.drop();
});
beforeEach(async () => {
  await truncateAll(t.db);
});

/**
 * A person whose profile carries the facts a draft may use AND the facts it
 * never may (the name, the desired conditions); the contact channels live on
 * the account row, never inside the profile (the schema drops them), so they
 * are structurally out of the generator's reach.
 */
async function seedPerson(): Promise<Person> {
  return first(
    await t.db
      .insert(persons)
      .values({
        name: "Taro Candidate",
        email: "taro.secret@example.com",
        resume: {
          schemaVersion: CANDIDATE_PROFILE_VERSION,
          basics: {
            name: "Taro Candidate",
            label: "Payment infrastructure SRE",
            summary: "Seven years in payments.",
          },
          work: [
            {
              name: "Payments Ltd.",
              position: "SRE",
              summary: "Operating payment infrastructure.",
            },
          ],
          skills: [{ name: "Kubernetes" }],
          desiredLocations: ["JP-13"],
          desiredSalaries: [{ currency: "JPY", min: 9_876_000, unit: "YEAR" }],
          mobility: "actively_looking",
        } as unknown as CandidateProfile,
        onboardedAt: ONBOARDED,
      })
      .returning(),
  );
}

async function seedCards(personId: string, count: number): Promise<string[]> {
  const jobIds: string[] = [];
  for (let index = 0; index < count; index += 1) {
    const organizationId = first(
      await t.db
        .insert(organizations)
        .values({ name: `Company ${String(index).padStart(2, "0")}` })
        .returning(),
    ).id;
    const title = `Job ${String(index).padStart(2, "0")}`;
    const jobId = first(
      await t.db
        .insert(jobs)
        .values({
          organizationId,
          title,
          posting: {
            schemaVersion: JOB_POSTING_VERSION,
            title,
            description: `${title} position.`,
            hiringOrganization: { name: `Company ${index}` },
          } as JobPosting,
          publishedAt: new Date("2026-09-01T00:00:00Z"),
        })
        .returning(),
    ).id;
    await t.db.insert(matchCards).values({
      personId,
      jobId,
      organizationId,
      drawnAt: NOW,
      round: 1,
      position: index,
    });
    jobIds.push(jobId);
  }
  return jobIds;
}

describe("runMatchNoteDraft", () => {
  it("fills null drafts once in round order up to one round and excludes names, email, phone and preferences from summaries (AC16)", async () => {
    const person = await seedPerson();
    const jobIds = await seedCards(person.id, MATCH_NOTE_DRAFT_CARDS_PER_RUN + 2);
    const generate = vi.fn(
      async (input: { jobTitle: string; profileSummary: string }) => `${input.jobTitle} note`,
    );
    const first_ = await runMatchNoteDraft(
      t.db,
      { personId: person.id },
      { now: () => NOW, draft: { generate } },
    );
    expect(first_).toEqual({ drafted: MATCH_NOTE_DRAFT_CARDS_PER_RUN, empty: 0 });
    expect(generate).toHaveBeenCalledTimes(MATCH_NOTE_DRAFT_CARDS_PER_RUN);
    // Round order: the first twenty positions, the last two untouched.
    expect(generate.mock.calls.map(([input]) => input.jobTitle)).toEqual(
      jobIds
        .slice(0, MATCH_NOTE_DRAFT_CARDS_PER_RUN)
        .map((_, index) => `Job ${String(index).padStart(2, "0")}`),
    );
    const rows = await t.db.select().from(matchCards).orderBy(matchCards.position);
    expect(rows.slice(0, MATCH_NOTE_DRAFT_CARDS_PER_RUN).map((row) => row.draft)).toEqual(
      rows
        .slice(0, MATCH_NOTE_DRAFT_CARDS_PER_RUN)
        .map((_, index) => `Job ${String(index).padStart(2, "0")} note`),
    );
    expect(rows.slice(MATCH_NOTE_DRAFT_CARDS_PER_RUN).map((row) => row.draft)).toEqual([
      null,
      null,
    ]);
    expect(rows[0]?.draftGeneratedAt?.getTime()).toBe(NOW.getTime());

    // What the generator saw of the person: facts, never the name, a contact channel or a desire.
    const summary = generate.mock.calls[0]?.[0].profileSummary ?? "";
    expect(summary).toContain("Payment infrastructure SRE");
    expect(summary).toContain("Kubernetes");
    for (const forbidden of [
      "Taro Candidate",
      "taro.secret@example.com",
      "9876000",
      "9,876,000",
      "JP-13",
    ]) {
      expect(summary).not.toContain(forbidden);
    }
    // Every attempt landed on the ledger, on the assessment's lane.
    const ledger = await t.db.select().from(llmSpendLedger);
    expect(ledger.map((row) => [row.lane, row.count])).toEqual([
      [MATCH_NOTE_DRAFT_LANE, MATCH_NOTE_DRAFT_CARDS_PER_RUN],
    ]);

    // A second run drafts only the two that had none — the twenty keep theirs.
    generate.mockClear();
    const second = await runMatchNoteDraft(
      t.db,
      { personId: person.id },
      { now: () => NOW, draft: { generate } },
    );
    expect(second).toEqual({ drafted: 2, empty: 0 });
    expect(generate.mock.calls.map(([input]) => input.jobTitle)).toEqual(["Job 20", "Job 21"]);
    const again = await t.db.select().from(matchCards).orderBy(matchCards.position);
    expect(again[0]?.draft).toBe("Job 00 note");
    // A third run finds nothing to do.
    generate.mockClear();
    expect(
      await runMatchNoteDraft(
        t.db,
        { personId: person.id },
        { now: () => NOW, draft: { generate } },
      ),
    ).toEqual({ drafted: 0, empty: 0 });
    expect(generate).not.toHaveBeenCalled();
  });

  it("reads match reply instructions once per run for every card, defaults by runtime language and preserves existing drafts after edits (AC6)", async () => {
    const person = await seedPerson();
    await seedCards(person.id, 3);
    const generate = vi.fn(
      async (input: { jobTitle: string; instruction: string }) => `${input.jobTitle} note`,
    );
    await runMatchNoteDraft(t.db, { personId: person.id }, { now: () => NOW, draft: { generate } });
    expect(generate).toHaveBeenCalledTimes(3);
    // No row: the default in the language the draft is written in.
    expect(new Set(generate.mock.calls.map(([input]) => input.instruction))).toEqual(
      new Set([DEFAULT_DRAFTING_INSTRUCTIONS.match[ASSESSMENT_RUN_LOCALE]]),
    );

    // The person rewrites the instruction: nothing standing is redrafted.
    await setDraftingInstruction(t.db, {
      personId: person.id,
      moment: "match",
      instruction: "Use a polite tone and mention one goal after joining.",
      locale: ASSESSMENT_RUN_LOCALE,
    });
    generate.mockClear();
    expect(
      await runMatchNoteDraft(
        t.db,
        { personId: person.id },
        { now: () => NOW, draft: { generate } },
      ),
    ).toEqual({ drafted: 0, empty: 0 });
    expect(generate).not.toHaveBeenCalled();
    const kept = await t.db.select().from(matchCards).orderBy(matchCards.position);
    expect(kept.map((row) => row.draft)).toEqual(["Job 00 note", "Job 01 note", "Job 02 note"]);

    // The next card that needs a draft is written under the person's own instruction.
    await seedCards(person.id, 1);
    await runMatchNoteDraft(t.db, { personId: person.id }, { now: () => NOW, draft: { generate } });
    expect(generate.mock.calls.map(([input]) => input.instruction)).toEqual([
      "Use a polite tone and mention one goal after joining.",
    ]);
  });

  it("leaves empty generations blank and skips answered cards, expired cards and missing people", async () => {
    const person = await seedPerson();
    const [open, answered] = await seedCards(person.id, 2);
    if (open === undefined || answered === undefined) throw new Error("fixture");
    await t.db
      .update(matchCards)
      .set({ answeredAt: NOW, answer: "passed" })
      .where(eq(matchCards.jobId, answered));
    const generate = vi.fn(async () => "   ");
    expect(
      await runMatchNoteDraft(
        t.db,
        { personId: person.id },
        { now: () => NOW, draft: { generate } },
      ),
    ).toEqual({ drafted: 0, empty: 1 });
    expect(generate).toHaveBeenCalledTimes(1);
    const rows = await t.db.select().from(matchCards);
    expect(rows.map((row) => [row.jobId, row.draft])).toEqual(
      expect.arrayContaining([
        [open, null],
        [answered, null],
      ]),
    );
    expect(
      await runMatchNoteDraft(
        t.db,
        { personId: "00000000-0000-0000-0000-000000000000" },
        { now: () => NOW, draft: { generate } },
      ),
    ).toEqual({ drafted: 0, empty: 0 });
  });
});

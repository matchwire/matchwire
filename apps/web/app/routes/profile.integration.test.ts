import { recordProfileCommits } from "../testing/candidate-profile-commits";
import { randomUUID } from "node:crypto";
import {
  candidateAuthUsers,
  closeDb,
  getCandidateProfile,
  getDb,
  llmSpendByLaneForDay,
  organizations,
  persons,
  saveCandidateProfile,
} from "@matchwire/db";
import { createTestDb, first, type TestDb, truncateAll } from "@matchwire/db/testing";
import { CANDIDATE_PROFILE_VERSION, type CandidateProfile } from "@matchwire/schema";
import { eq, sql } from "drizzle-orm";
import { RouterContextProvider } from "react-router";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { signUpCandidate } from "../auth/candidate-actions.server";
import { getCandidateAuth } from "../auth/candidate.server";
import { i18nextMiddleware } from "../i18n/i18next.server";
import enProfile from "../locales/en/profile.json";
import enRewrite from "../locales/en/rewrite.json";
import { applyEntryChange } from "../profile-entries.server";
import { checkRewriteRateLimit, rewriteText } from "../rewrite.server";
import { action, loader } from "./profile";

// Exercise the action for real while mocking only the key-dependent LLM seam
// and Redis-backed rate limiter.
vi.mock("../rewrite.server", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../rewrite.server")>();
  return { ...actual, rewriteText: vi.fn(), checkRewriteRateLimit: vi.fn() };
});
// Passthrough by default; one test forces the conflict arm, which value-addressed
// deletes made unreachable through data alone (only a raced choke write hits it).
vi.mock("../profile-entries.server", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../profile-entries.server")>();
  return { ...actual, applyEntryChange: vi.fn(actual.applyEntryChange) };
});
const rewriteTextMock = vi.mocked(rewriteText);
const rateLimitMock = vi.mocked(checkRewriteRateLimit);
const applyEntryChangeMock = vi.mocked(applyEntryChange);

/**
 * With a real database (ADR-0056), entry-level intents rebuild the current
 * document and save through `saveCandidateProfile`. Independent concurrent
 * edits survive one conflict retry; stale deletes return 409 without writes;
 * unexposed fields survive entry edits; and basics updates cannot transport
 * negotiation fields owned by `/conditions`.
 */

let t: TestDb;
let previousUrl: string | undefined;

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
  first(await t.db.insert(organizations).values({ name: "organization A" }).returning());
});

function cookieOf(headers: Headers): string {
  return headers
    .getSetCookie()
    .map((line) => line.split(";")[0])
    .join("; ");
}

async function candidateSession(): Promise<{
  cookie: string;
  personId: string;
  organizationId: string;
}> {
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
  // Persons are service-global; the disclosure organization is the sole seeded org.
  const [org] = await t.db.select({ id: organizations.id }).from(organizations).limit(1);
  if (org === undefined) throw new Error("organization missing");
  return { cookie: cookieOf(result.headers), personId: person.id, organizationId: org.id };
}

/** Run the profile action on a prebuilt form (multipart-capable) as the router would. */
async function runForm(cookie: string, form: FormData): Promise<unknown> {
  const request = new Request("http://localhost/profile", {
    method: "POST",
    body: form,
    headers: { cookie },
  });
  const context = new RouterContextProvider();
  let result: unknown;
  await i18nextMiddleware({ request, context, params: {} } as never, async () => {
    result = await action({ request, context, params: {} } as unknown as Parameters<
      typeof action
    >[0]);
    return new Response(null);
  });
  return result;
}

/** Run the profile action exactly as the router would (real i18n middleware). */
async function runIntent(cookie: string, fields: Record<string, string>): Promise<unknown> {
  const form = new FormData();
  for (const [key, value] of Object.entries(fields)) form.set(key, value);
  return await runForm(cookie, form);
}

const statusOf = (result: unknown): number | undefined =>
  (result as { init?: { status?: number } }).init?.status;

async function versionsOf(personId: string): Promise<number[]> {
  const rows = await t.db.execute(
    sql`SELECT version FROM profile_versions WHERE person_id = ${personId} ORDER BY version`,
  );
  return rows.rows.map((row) => Number(row.version));
}

async function resumeOf(personId: string): Promise<CandidateProfile> {
  const record = await getCandidateProfile(getDb(), personId);
  if (record === null) throw new Error("profile missing");
  return record.resume;
}

/** Seed one saved version through the real choke (as another writer would). */
async function seedResume(
  personId: string,
  resume: CandidateProfile,
  expectedVersion: number,
): Promise<number> {
  const saved = await saveCandidateProfile(getDb(), {
    personId,
    resume,
    expectedVersion,
  });
  return saved.version;
}

const baseResume = (name = "Taro Candidate"): CandidateProfile => ({
  schemaVersion: CANDIDATE_PROFILE_VERSION,
  basics: { name },
});

describe("upsert-entry", () => {
  it("appends a minimal work entry with only company and title and bumps the version", async () => {
    const { cookie, personId } = await candidateSession();
    const { calls, prepared } = await recordProfileCommits(true);
    const result = await runIntent(cookie, {
      _action: "upsert-entry",
      section: "work",
      index: "0",
      entry: JSON.stringify({ name: "ACME Ltd.", position: "Senior Engineer" }),
      expectedVersion: "1",
    });
    expect(result).toEqual({ ok: true, version: 2 });
    expect(calls).toMatchObject([
      { personId, source: "ui", materialAdded: true, matchingReady: false },
    ]);
    expect(calls[0]?.operation).toBe(prepared.get(personId));
    const resume = await resumeOf(personId);
    expect(resume.work).toEqual([
      { name: "ACME Ltd.", position: "Senior Engineer", provenance: "provided" },
    ]);
    expect(await versionsOf(personId)).toEqual([1, 2]);
  });

  it("two tabs editing different sections both survive (one conflict retry)", async () => {
    const { cookie, personId } = await candidateSession();
    // Tab A saves a work entry at version 1 → version 2.
    const a = await runIntent(cookie, {
      _action: "upsert-entry",
      section: "work",
      index: "0",
      entry: JSON.stringify({ name: "ACME Ltd.", position: "Engineer" }),
      expectedVersion: "1",
    });
    expect(a).toEqual({ ok: true, version: 2 });
    // Tab B still holds version 1; its education save retries against version 2.
    const b = await runIntent(cookie, {
      _action: "upsert-entry",
      section: "education",
      index: "0",
      entry: JSON.stringify({ institution: "Minazuki Institute of Technology" }),
      expectedVersion: "1",
    });
    expect(b).toEqual({ ok: true, version: 3 });
    const resume = await resumeOf(personId);
    expect(resume.work?.[0]?.name).toBe("ACME Ltd.");
    expect(resume.education?.[0]?.institution).toBe("Minazuki Institute of Technology");
  });

  it("preserves hidden team, workplaceType, highlights and provenance fields on edit", async () => {
    const { cookie, personId } = await candidateSession();
    const version = await seedResume(
      personId,
      {
        ...baseResume(),
        work: [
          {
            name: "Inferred Ltd.",
            position: "Engineer",
            team: "Payments",
            workplaceType: "hybrid",
            highlights: ["led the rebuild"],
            sideJob: false,
            startDate: "2020-04",
            provenance: "inferred",
          },
        ],
      },
      1,
    );
    // The form submits only exposed fields while changing the entry's title.
    const result = await runIntent(cookie, {
      _action: "upsert-entry",
      section: "work",
      index: "0",
      entry: JSON.stringify({
        name: "Inferred Ltd.",
        position: "Staff Engineer",
        startDate: "2020-04",
        employmentType: "CONTRACTOR",
      }),
      expectedVersion: String(version),
    });
    expect(result).toEqual({ ok: true, version: version + 1 });
    const resume = await resumeOf(personId);
    expect(resume.work?.[0]).toEqual({
      name: "Inferred Ltd.",
      position: "Staff Engineer",
      team: "Payments",
      workplaceType: "hybrid",
      highlights: ["led the rebuild"],
      sideJob: false,
      startDate: "2020-04",
      // The submission carried no declaration, so the write choke healed the
      // open-ended period to an explicit ongoing.
      current: true,
      employmentType: "CONTRACTOR",
      provenance: "inferred",
    });
  });

  it("an exposed field ABSENT from the submission is cleared (department removed)", async () => {
    const { cookie, personId } = await candidateSession();
    const version = await seedResume(
      personId,
      {
        ...baseResume(),
        work: [
          {
            name: "ACME",
            position: "Engineer",
            department: "Payments team",
            provenance: "provided",
          },
        ],
      },
      1,
    );
    await runIntent(cookie, {
      _action: "upsert-entry",
      section: "work",
      index: "0",
      entry: JSON.stringify({ name: "ACME", position: "Engineer" }),
      expectedVersion: String(version),
    });
    const resume = await resumeOf(personId);
    expect(resume.work?.[0]?.department).toBeUndefined();
  });

  it("insert=1 splices at the index (the undo restore path keeps the order)", async () => {
    const { cookie, personId } = await candidateSession();
    const version = await seedResume(
      personId,
      {
        ...baseResume(),
        work: [
          { name: "Company A", position: "One", provenance: "provided" },
          { name: "Company B", position: "Two", provenance: "provided" },
        ],
      },
      1,
    );
    const result = await runIntent(cookie, {
      _action: "upsert-entry",
      section: "work",
      index: "1",
      insert: "1",
      entry: JSON.stringify({ name: "Company A", position: "One-Point-Five" }),
      expectedVersion: String(version),
    });
    expect(result).toEqual({ ok: true, version: version + 1 });
    const resume = await resumeOf(personId);
    expect(resume.work?.map((entry) => entry.position)).toEqual(["One", "One-Point-Five", "Two"]);
  });

  it("a contract-invalid entry returns TRANSLATED fieldErrors 400 and writes nothing", async () => {
    const { cookie, personId } = await candidateSession();
    const result = await runIntent(cookie, {
      _action: "upsert-entry",
      section: "skills",
      index: "0",
      entry: JSON.stringify({ name: "" }),
      expectedVersion: "1",
    });
    expect(statusOf(result)).toBe(400);
    expect((result as { data: unknown }).data).toEqual({
      fieldErrors: [{ path: "skills.0.name", message: enProfile.editor.error.required }],
    });
    // The raw Zod English never reaches the response body.
    expect(JSON.stringify((result as { data: unknown }).data)).not.toContain("Invalid");
    expect(await versionsOf(personId)).toEqual([1]);
  });

  it("rejects update-basics without a previously saved name using name-specific copy and no writes", async () => {
    const { cookie, personId } = await candidateSession();
    const named = await runIntent(cookie, {
      _action: "update-basics",
      basics: JSON.stringify({ name: "Taro Candidate" }),
      expectedVersion: "1",
    });
    expect(named).toMatchObject({ ok: true, version: 2 });
    const result = await runIntent(cookie, {
      _action: "update-basics",
      basics: JSON.stringify({ summary: "An introduction." }),
      expectedVersion: "2",
    });
    expect(statusOf(result)).toBe(400);
    expect((result as { data: unknown }).data).toEqual({
      fieldErrors: [{ path: "basics.name", message: enProfile.editor.error.nameRequired }],
    });
    expect(await versionsOf(personId)).toEqual([1, 2]);
    expect((await resumeOf(personId)).basics).toEqual({ name: "Taro Candidate" });
  });

  it("rejects an empty string name with required-field copy and treats a missing key as unset", async () => {
    const { cookie, personId } = await candidateSession();
    const result = await runIntent(cookie, {
      _action: "update-basics",
      basics: JSON.stringify({ name: "" }),
      expectedVersion: "1",
    });
    expect(statusOf(result)).toBe(400);
    expect((result as { data: unknown }).data).toEqual({
      fieldErrors: [{ path: "basics.name", message: enProfile.editor.error.required }],
    });
    expect(await versionsOf(personId)).toEqual([1]);
  });

  it("maps violations outside profile vocabulary to the generic invalid message", async () => {
    const { cookie, personId } = await candidateSession();
    const email = await runIntent(cookie, {
      _action: "update-basics",
      basics: JSON.stringify({ name: "Taro Candidate", email: "not-an-email" }),
      expectedVersion: "1",
    });
    expect(statusOf(email)).toBe(400);
    expect((email as { data: unknown }).data).toEqual({
      fieldErrors: [{ path: "basics", message: enProfile.editor.error.invalid }],
    });

    const awardDate = await runIntent(cookie, {
      _action: "upsert-entry",
      section: "awards",
      index: "0",
      entry: JSON.stringify({ title: "President Award", date: "Next year" }),
      expectedVersion: "1",
    });
    expect(statusOf(awardDate)).toBe(400);
    expect((awardDate as { data: unknown }).data).toEqual({
      fieldErrors: [{ path: "awards.0.date", message: enProfile.editor.error.invalid }],
    });
    expect(await versionsOf(personId)).toEqual([1]);
  });

  it("rejects an unknown section and malformed JSON with 400", async () => {
    const { cookie, personId } = await candidateSession();
    const badSection = await runIntent(cookie, {
      _action: "upsert-entry",
      section: "basics",
      index: "0",
      entry: JSON.stringify({ name: "x" }),
      expectedVersion: "1",
    });
    expect(statusOf(badSection)).toBe(400);
    const badJson = await runIntent(cookie, {
      _action: "upsert-entry",
      section: "work",
      index: "0",
      entry: "{not json",
      expectedVersion: "1",
    });
    expect(statusOf(badJson)).toBe(400);
    expect(await versionsOf(personId)).toEqual([1]);
  });
});

describe("bulk-add-skills", () => {
  it("adds three names separated by Japanese commas in one version increment", async () => {
    const { cookie, personId } = await candidateSession();
    const result = await runIntent(cookie, {
      _action: "bulk-add-skills",
      names: JSON.stringify(["Go", "Kubernetes", "On-call design"]),
      expectedVersion: "1",
    });
    expect(result).toEqual({ ok: true, version: 2 });
    const resume = await resumeOf(personId);
    expect(resume.skills).toEqual([
      { name: "Go", provenance: "provided" },
      { name: "Kubernetes", provenance: "provided" },
      { name: "On-call design", provenance: "provided" },
    ]);
    // ONE version bump for the whole batch.
    expect(await versionsOf(personId)).toEqual([1, 2]);
  });

  it("skips existing names, blanks and batch duplicates without bumping the version for an all-duplicate batch", async () => {
    const { cookie, personId } = await candidateSession();
    const version = await seedResume(
      personId,
      {
        ...baseResume(),
        skills: [
          {
            name: "Go",
            provenance: "provided",
            proficiency: { scale: "mw7", level: 4 },
          },
        ],
      },
      1,
    );
    const result = await runIntent(cookie, {
      _action: "bulk-add-skills",
      names: JSON.stringify([" Go ", "", "Rust", "Rust"]),
      expectedVersion: String(version),
    });
    const bumpedVersion = version + 1;
    expect(result).toEqual({ ok: true, version: bumpedVersion });
    const resume = await resumeOf(personId);
    // Adding Rust preserves the existing Go proficiency metadata.
    expect(resume.skills).toEqual([
      { name: "Go", provenance: "provided", proficiency: { scale: "mw7", level: 4 } },
      { name: "Rust", provenance: "provided" },
    ]);

    // A fully duplicate batch succeeds as a no-op without a version bump.
    const noop = await runIntent(cookie, {
      _action: "bulk-add-skills",
      names: JSON.stringify(["Go", "Rust"]),
      expectedVersion: String(bumpedVersion),
    });
    expect(noop).toEqual({ ok: true, version: bumpedVersion });
    expect(await versionsOf(personId)).toEqual([1, version, bumpedVersion]);
  });

  it("skips saved spelling variants by folded key and adds only the first folded batch match", async () => {
    const { cookie, personId } = await candidateSession();
    const version = await seedResume(
      personId,
      {
        ...baseResume(),
        skills: [{ name: "Go", provenance: "provided" }],
      },
      1,
    );
    const result = await runIntent(cookie, {
      _action: "bulk-add-skills",
      // "ｇｏ" folds onto the stored Go; the kana pair folds onto one key.
      names: JSON.stringify(["ｇｏ", "タイプスクリプト", "たいぷすくりぷと"]),
      expectedVersion: String(version),
    });
    const bumpedVersion = version + 1;
    expect(result).toEqual({ ok: true, version: bumpedVersion });
    const resume = await resumeOf(personId);
    expect(resume.skills).toEqual([
      { name: "Go", provenance: "provided" },
      { name: "タイプスクリプト", provenance: "provided" },
    ]);

    // A batch that is ONLY fold respellings of stored skills bumps nothing.
    const noop = await runIntent(cookie, {
      _action: "bulk-add-skills",
      names: JSON.stringify([" ＧＯ ", "たいぷ すくりぷと"]),
      expectedVersion: String(bumpedVersion),
    });
    expect(noop).toEqual({ ok: true, version: bumpedVersion });
    expect(await versionsOf(personId)).toEqual([1, version, bumpedVersion]);
  });

  it("returns 400 without writes for non-array, empty or invalid JSON names", async () => {
    const { cookie, personId } = await candidateSession();
    for (const names of ["{not json", JSON.stringify([]), JSON.stringify("Go")]) {
      const result = await runIntent(cookie, {
        _action: "bulk-add-skills",
        names,
        expectedVersion: "1",
      });
      expect(statusOf(result)).toBe(400);
    }
    expect(await versionsOf(personId)).toEqual([1]);
  });
});

describe("full-document save rejection", () => {
  it("returns 400 without writing for the legacy profile document field", async () => {
    const { cookie, personId } = await candidateSession();
    const result = await runIntent(cookie, {
      profile: JSON.stringify({
        schemaVersion: CANDIDATE_PROFILE_VERSION,
        basics: { name: "Taro Hijack" },
      }),
      expectedVersion: "1",
    });
    expect(statusOf(result)).toBe(400);
    expect(await versionsOf(personId)).toEqual([1]);
    // The nameless sign-up profile is untouched by the refusal.
    expect((await resumeOf(personId)).basics.name).toBeUndefined();
  });

  it("returns 400 for unknown _action values", async () => {
    const { cookie } = await candidateSession();
    const result = await runIntent(cookie, { _action: "save-everything" });
    expect(statusOf(result)).toBe(400);
  });
});

describe("delete-entry", () => {
  const twoEntries = (): CandidateProfile => ({
    ...baseResume(),
    work: [
      { name: "Company A", position: "One", provenance: "provided" },
      { name: "Company B", position: "Two", provenance: "provided" },
    ],
  });

  it("deletes the entry when the snapshot matches", async () => {
    const { cookie, personId } = await candidateSession();
    const version = await seedResume(personId, twoEntries(), 1);
    const result = await runIntent(cookie, {
      _action: "delete-entry",
      section: "work",
      index: "0",
      snapshot: JSON.stringify({ name: "Company A", position: "One", provenance: "provided" }),
      expectedVersion: String(version),
    });
    expect(result).toEqual({ ok: true, version: version + 1 });
    const resume = await resumeOf(personId);
    expect(resume.work?.map((entry) => entry.position)).toEqual(["Two"]);
  });

  it("a stale delete still applies when the latest entry deep-equals the snapshot", async () => {
    const { cookie, personId } = await candidateSession();
    const version = await seedResume(personId, twoEntries(), 1);
    // Another writer bumps the version WITHOUT touching the target entry.
    const bumped = await seedResume(
      personId,
      {
        ...twoEntries(),
        education: [{ institution: "Minazuki Institute of Technology", provenance: "provided" }],
      },
      version,
    );
    const result = await runIntent(cookie, {
      _action: "delete-entry",
      section: "work",
      index: "1",
      snapshot: JSON.stringify({ name: "Company B", position: "Two", provenance: "provided" }),
      expectedVersion: String(version),
    });
    expect(result).toEqual({ ok: true, version: bumped + 1 });
    const resume = await resumeOf(personId);
    expect(resume.work?.map((entry) => entry.position)).toEqual(["One"]);
    expect(resume.education?.[0]?.institution).toBe("Minazuki Institute of Technology");
  });

  it("treats stale deletion as a successful no-op and preserves the entry edited elsewhere", async () => {
    const { cookie, personId } = await candidateSession();
    const version = await seedResume(personId, twoEntries(), 1);
    // Another writer EDITED the target entry meanwhile.
    const changed: CandidateProfile = {
      ...twoEntries(),
      work: [
        { name: "Company A", position: "One (renamed)", provenance: "provided" },
        { name: "Company B", position: "Two", provenance: "provided" },
      ],
    };
    const bumped = await seedResume(personId, changed, version);
    const result = await runIntent(cookie, {
      _action: "delete-entry",
      section: "work",
      index: "0",
      snapshot: JSON.stringify({ name: "Company A", position: "One", provenance: "provided" }),
      expectedVersion: String(version),
    });
    // No deep-equal target remains: the intent is met, nothing is written.
    expect(result).toEqual({ ok: true, version: bumped, noop: true });
    expect(await versionsOf(personId)).toEqual([1, version, bumped]);
    const resume = await resumeOf(personId);
    expect(resume.work?.length).toBe(2);
  });

  it("includes a machine-readable marker and refreshed copy in conflict responses", async () => {
    const { cookie } = await candidateSession();
    // Only a write raced at the choke still yields conflict; force that arm.
    applyEntryChangeMock.mockResolvedValueOnce({ conflict: true });
    const result = await runIntent(cookie, {
      _action: "delete-entry",
      section: "work",
      index: "0",
      snapshot: JSON.stringify({ name: "Company A", position: "One", provenance: "provided" }),
      expectedVersion: "1",
    });
    expect(statusOf(result)).toBe(409);
    // The request carries no locale signal, so i18nextMiddleware resolves en —
    // pin the catalog value itself rather than a hardcoded string.
    expect((result as { data: unknown }).data).toEqual({
      error: enProfile.save.conflict,
      conflict: true,
    });
  });
});

describe("stale tab saves compared against values at open time", () => {
  const acme = { name: "ACME", position: "Engineer", provenance: "provided" } as const;
  const opened = (): CandidateProfile => ({
    ...baseResume(),
    basics: { name: "Taro Candidate", label: "Engineer" },
    work: [{ ...acme }],
  });

  it("saves a title-only edit from a stale tab and preserves a summary written elsewhere", async () => {
    const { cookie, personId } = await candidateSession();
    const version = await seedResume(personId, opened(), 1);
    const elsewhere = await seedResume(
      personId,
      {
        ...opened(),
        basics: { ...opened().basics, summary: "Ten years in payment infrastructure." },
      },
      version,
    );
    const result = await runIntent(cookie, {
      _action: "update-basics",
      basics: JSON.stringify({ name: "Taro Candidate", label: "Tech lead" }),
      base: JSON.stringify(opened().basics),
      expectedVersion: String(version),
    });
    expect(result).toEqual({ ok: true, version: elsewhere + 1 });
    expect((await resumeOf(personId)).basics).toEqual({
      name: "Taro Candidate",
      label: "Tech lead",
      summary: "Ten years in payment infrastructure.",
    });
  });

  it("returns 409 without writing for divergent edits to the same basics field", async () => {
    const { cookie, personId } = await candidateSession();
    const version = await seedResume(personId, opened(), 1);
    const elsewhere = await seedResume(
      personId,
      { ...opened(), basics: { ...opened().basics, label: "Manager" } },
      version,
    );
    const result = await runIntent(cookie, {
      _action: "update-basics",
      basics: JSON.stringify({ name: "Taro Candidate", label: "Tech lead" }),
      base: JSON.stringify(opened().basics),
      expectedVersion: String(version),
    });
    expect(statusOf(result)).toBe(409);
    expect((result as { data: unknown }).data).toEqual({
      error: enProfile.save.conflict,
      conflict: true,
    });
    expect(await versionsOf(personId)).toEqual([1, version, elsewhere]);
    expect((await resumeOf(personId)).basics.label).toBe("Manager");
  });

  it("edits the originally opened work entry and preserves a newly prepended entry", async () => {
    const { cookie, personId } = await candidateSession();
    const version = await seedResume(personId, opened(), 1);
    const added = { name: "New Company", position: "CTO", provenance: "provided" } as const;
    const elsewhere = await seedResume(
      personId,
      { ...opened(), work: [{ ...added }, { ...acme }] },
      version,
    );
    const result = await runIntent(cookie, {
      _action: "upsert-entry",
      section: "work",
      index: "0",
      entry: JSON.stringify({ name: "ACME", position: "Senior Engineer" }),
      snapshot: JSON.stringify(acme),
      expectedVersion: String(version),
    });
    expect(result).toEqual({ ok: true, version: elsewhere + 1 });
    expect((await resumeOf(personId)).work).toEqual([
      added,
      { name: "ACME", position: "Senior Engineer", provenance: "provided" },
    ]);
  });

  it.each([
    ["edited", [{ ...acme, position: "Lead" }]],
    ["deleted", []],
  ])(
    "returns 409 without writing when the opened work entry was %s elsewhere",
    async (_label, work) => {
      const { cookie, personId } = await candidateSession();
      const version = await seedResume(personId, opened(), 1);
      const elsewhere = await seedResume(personId, { ...opened(), work }, version);
      const result = await runIntent(cookie, {
        _action: "upsert-entry",
        section: "work",
        index: "0",
        entry: JSON.stringify({ name: "ACME", position: "Senior Engineer" }),
        snapshot: JSON.stringify(acme),
        expectedVersion: String(version),
      });
      expect(statusOf(result)).toBe(409);
      expect(await versionsOf(personId)).toEqual([1, version, elsewhere]);
      expect((await resumeOf(personId)).work).toEqual(work);
    },
  );

  it("preserves work entries added elsewhere when appending from a stale tab", async () => {
    const { cookie, personId } = await candidateSession();
    const version = await seedResume(personId, opened(), 1);
    const added = { name: "New Company", position: "CTO", provenance: "provided" } as const;
    const elsewhere = await seedResume(
      personId,
      { ...opened(), work: [{ ...acme }, { ...added }] },
      version,
    );
    const result = await runIntent(cookie, {
      _action: "upsert-entry",
      section: "work",
      index: "1",
      entry: JSON.stringify({ name: "Stale Tab Co.", position: "Engineer" }),
      insert: "1",
      expectedVersion: String(version),
    });
    expect(result).toEqual({ ok: true, version: elsewhere + 1 });
    expect((await resumeOf(personId)).work?.map((entry) => entry.name)).toEqual([
      "ACME",
      "Stale Tab Co.",
      "New Company",
    ]);
  });

  it("treats omitted empty saved basics fields as unchanged", async () => {
    const { cookie, personId } = await candidateSession();
    const stored: CandidateProfile = {
      ...opened(),
      basics: {
        name: "Taro Candidate",
        label: "",
        profiles: [{ network: "GitHub", username: "" }],
      },
    };
    const version = await seedResume(personId, stored, 1);
    const elsewhere = await seedResume(
      personId,
      {
        ...stored,
        basics: {
          name: "Taro Candidate",
          label: "Manager",
          profiles: [{ network: "GitHub", username: "" }, { network: "Qiita" }],
        },
      },
      version,
    );
    const result = await runIntent(cookie, {
      _action: "update-basics",
      basics: JSON.stringify({
        name: "Taro Candidate",
        summary: "Ten years in payment infrastructure.",
        profiles: [{ network: "GitHub" }],
      }),
      base: JSON.stringify(stored.basics),
      expectedVersion: String(version),
    });
    expect(result).toEqual({ ok: true, version: elsewhere + 1 });
    expect((await resumeOf(personId)).basics).toEqual({
      name: "Taro Candidate",
      label: "Manager",
      profiles: [{ network: "GitHub", username: "" }, { network: "Qiita" }],
      summary: "Ten years in payment infrastructure.",
    });
  });

  it("writes once with opening values when the version is current", async () => {
    const { cookie, personId } = await candidateSession();
    const version = await seedResume(personId, opened(), 1);
    const basics = await runIntent(cookie, {
      _action: "update-basics",
      basics: JSON.stringify({
        name: "Taro Candidate",
        summary: "Ten years in payment infrastructure.",
      }),
      base: JSON.stringify(opened().basics),
      expectedVersion: String(version),
    });
    expect(basics).toEqual({ ok: true, version: version + 1 });
    const work = await runIntent(cookie, {
      _action: "upsert-entry",
      section: "work",
      index: "0",
      entry: JSON.stringify({ name: "ACME", position: "Senior Engineer" }),
      snapshot: JSON.stringify(acme),
      expectedVersion: String(version + 1),
    });
    expect(work).toEqual({ ok: true, version: version + 2 });
    const resume = await resumeOf(personId);
    expect(resume.basics).toEqual({
      name: "Taro Candidate",
      summary: "Ten years in payment infrastructure.",
    });
    expect(resume.work).toEqual([{ ...acme, position: "Senior Engineer" }]);
  });

  it("replaces basics and matches work by position when opening values are absent", async () => {
    const { cookie, personId } = await candidateSession();
    const version = await seedResume(personId, opened(), 1);
    const added = { name: "New Company", position: "CTO", provenance: "provided" } as const;
    const elsewhere = await seedResume(
      personId,
      {
        ...opened(),
        basics: { ...opened().basics, summary: "Ten years in payment infrastructure." },
        work: [{ ...added }, { ...acme }],
      },
      version,
    );
    const basics = await runIntent(cookie, {
      _action: "update-basics",
      basics: JSON.stringify({ name: "Taro Candidate", label: "Tech lead" }),
      expectedVersion: String(version),
    });
    expect(basics).toEqual({ ok: true, version: elsewhere + 1 });
    const work = await runIntent(cookie, {
      _action: "upsert-entry",
      section: "work",
      index: "0",
      entry: JSON.stringify({ name: "ACME", position: "Senior Engineer" }),
      expectedVersion: String(version),
    });
    expect(work).toEqual({ ok: true, version: elsewhere + 2 });
    const resume = await resumeOf(personId);
    expect(resume.basics).toEqual({ name: "Taro Candidate", label: "Tech lead" });
    expect(resume.work?.map((entry) => entry.name)).toEqual(["ACME", "ACME"]);
  });

  it("returns 400 without writing for malformed opening values", async () => {
    const { cookie, personId } = await candidateSession();
    const version = await seedResume(personId, opened(), 1);
    const results = [
      await runIntent(cookie, {
        _action: "update-basics",
        basics: JSON.stringify({ name: "Taro Candidate" }),
        base: "[1]",
        expectedVersion: String(version),
      }),
      await runIntent(cookie, {
        _action: "upsert-entry",
        section: "work",
        index: "0",
        entry: JSON.stringify({ name: "ACME", position: "Lead" }),
        snapshot: "{",
        expectedVersion: String(version),
      }),
    ];
    expect(results.map(statusOf)).toEqual([400, 400]);
    expect(await versionsOf(personId)).toEqual([1, version]);
  });
});

describe("update-basics", () => {
  it("replaces the basics group and preserves entry sections and profiles", async () => {
    const { cookie, personId } = await candidateSession();
    const version = await seedResume(
      personId,
      {
        ...baseResume(),
        basics: {
          name: "Taro Candidate",
          profiles: [{ network: "GitHub", username: "taro" }],
        },
        work: [{ name: "ACME", position: "Engineer", provenance: "provided" }],
      },
      1,
    );
    const result = await runIntent(cookie, {
      _action: "update-basics",
      basics: JSON.stringify({
        name: "Taro Candidate",
        summary: "Ten years building payment infrastructure.",
        profiles: [{ network: "GitHub", username: "taro" }],
      }),
      expectedVersion: String(version),
    });
    expect(result).toEqual({ ok: true, version: version + 1 });
    const resume = await resumeOf(personId);
    expect(resume.basics.summary).toBe("Ten years building payment infrastructure.");
    expect(resume.basics.profiles).toEqual([{ network: "GitHub", username: "taro" }]);
    expect(resume.work?.length).toBe(1);
  });

  it("ignores negotiation payloads in update-basics", async () => {
    const { cookie, personId } = await candidateSession();
    const version = await seedResume(
      personId,
      {
        ...baseResume(),
        currentSalary: { amount: 8000000, currency: "JPY", provenance: "provided" },
        work: [{ name: "ACME", position: "Engineer", provenance: "provided" }],
      },
      1,
    );
    // Forged negotiation data is ignored; conditions retain ownership of salary.
    const result = await runIntent(cookie, {
      _action: "update-basics",
      basics: JSON.stringify({
        name: "Taro Candidate",
        summary: "Ten years building payment infrastructure.",
      }),
      negotiation: JSON.stringify({ currentSalary: null }),
      expectedVersion: String(version),
    });
    const bumpedVersion = version + 1;
    expect(result).toEqual({ ok: true, version: bumpedVersion });
    const resume = await resumeOf(personId);
    expect(resume.basics.summary).toBe("Ten years building payment infrastructure.");
    expect(resume.currentSalary).toEqual({
      amount: 8000000,
      currency: "JPY",
      provenance: "provided",
    });
    expect(resume.work?.length).toBe(1);

    // Negotiation data alone is invalid because this intent accepts basics only.
    const negotiationOnly = await runIntent(cookie, {
      _action: "update-basics",
      negotiation: JSON.stringify({ currentSalary: null }),
      expectedVersion: String(bumpedVersion),
    });
    expect(statusOf(negotiationOnly)).toBe(400);
    expect((await resumeOf(personId)).currentSalary).toEqual({
      amount: 8000000,
      currency: "JPY",
      provenance: "provided",
    });
  });

  it("no basics → 400", async () => {
    const { cookie } = await candidateSession();
    const result = await runIntent(cookie, {
      _action: "update-basics",
      expectedVersion: "1",
    });
    expect(statusOf(result)).toBe(400);
  });
});

describe("single free-text name in update-basics (ADR-0188)", () => {
  const nameRowOf = async (personId: string) => {
    const [row] = await t.db
      .select({
        name: persons.name,
      })
      .from(persons)
      .where(eq(persons.id, personId));
    return row;
  };
  const authNameOf = async (personId: string): Promise<string | undefined> => {
    const [row] = await t.db
      .select({ name: candidateAuthUsers.name })
      .from(candidateAuthUsers)
      .where(eq(candidateAuthUsers.personId, personId));
    return row?.name;
  };

  it("folds repeated spaces in the person, profile and auth record in one save", async () => {
    const { cookie, personId } = await candidateSession();
    const result = await runIntent(cookie, {
      _action: "update-basics",
      basics: JSON.stringify({ name: "Smith   Hana", label: "PM" }),
      expectedVersion: "1",
    });
    expect(result).toEqual({ ok: true, version: 2 });
    expect(await versionsOf(personId)).toEqual([1, 2]);
    expect(await nameRowOf(personId)).toEqual({ name: "Smith Hana" });
    expect((await resumeOf(personId)).basics).toEqual({ name: "Smith Hana", label: "PM" });
    expect(await authNameOf(personId)).toBe("Smith Hana");
  });
});

describe("one-way sync from update-basics to auth user.name", () => {
  const authNameOf = async (personId: string): Promise<string | undefined> => {
    const [row] = await t.db
      .select({ name: candidateAuthUsers.name })
      .from(candidateAuthUsers)
      .where(eq(candidateAuthUsers.personId, personId));
    return row?.name;
  };

  it("syncs a successfully saved nonempty name to candidate_auth_users.name", async () => {
    const { cookie, personId } = await candidateSession();
    expect(await authNameOf(personId)).toBe("");
    const result = await runIntent(cookie, {
      _action: "update-basics",
      basics: JSON.stringify({ name: "Taro Candidate" }),
      expectedVersion: "1",
    });
    expect(result).toEqual({ ok: true, version: 2 });
    expect(await authNameOf(personId)).toBe("Taro Candidate");
  });

  it("saves an unnamed profile without invoking sync when no prior name exists", async () => {
    // The nameless save lands (nothing stored to erase); no name was written,
    // so the one-way sync has nothing to carry and stays untouched.
    const { cookie, personId } = await candidateSession();
    const updateUserSpy = vi.spyOn(getCandidateAuth().api, "updateUser");
    const result = await runIntent(cookie, {
      _action: "update-basics",
      basics: JSON.stringify({ summary: "An introduction." }),
      expectedVersion: "1",
    });
    expect(result).toEqual({ ok: true, version: 2 });
    expect(updateUserSpy).not.toHaveBeenCalled();
    expect(await authNameOf(personId)).toBe("");
    updateUserSpy.mockRestore();
  });

  it("syncs only when the name changed since opening", async () => {
    const { cookie, personId } = await candidateSession();
    const version = await seedResume(personId, baseResume("Taro Candidate"), 1);
    // Another writer renames the person after the stale tab opened.
    const elsewhere = await seedResume(personId, baseResume("Hana Elsewhere"), version);
    const updateUserSpy = vi.spyOn(getCandidateAuth().api, "updateUser");
    const untouched = await runIntent(cookie, {
      _action: "update-basics",
      basics: JSON.stringify({ name: "Taro Candidate", label: "PM" }),
      base: JSON.stringify({ name: "Taro Candidate" }),
      expectedVersion: String(version),
    });
    expect(untouched).toEqual({ ok: true, version: elsewhere + 1 });
    expect((await resumeOf(personId)).basics.name).toBe("Hana Elsewhere");
    expect(updateUserSpy).not.toHaveBeenCalled();
    const renamed = await runIntent(cookie, {
      _action: "update-basics",
      basics: JSON.stringify({ name: "Jiro Candidate", label: "PM" }),
      base: JSON.stringify({ name: "Hana Elsewhere", label: "PM" }),
      expectedVersion: String(elsewhere + 1),
    });
    expect(renamed).toEqual({ ok: true, version: elsewhere + 2 });
    expect(await authNameOf(personId)).toBe("Jiro Candidate");
    updateUserSpy.mockRestore();
  });

  it("returns profile save success even if best-effort updateUser sync throws", async () => {
    const { cookie, personId } = await candidateSession();
    const updateUserSpy = vi
      .spyOn(getCandidateAuth().api, "updateUser")
      .mockRejectedValueOnce(new Error("auth is down"));
    const result = await runIntent(cookie, {
      _action: "update-basics",
      basics: JSON.stringify({ name: "Taro Candidate" }),
      expectedVersion: "1",
    });
    expect(result).toEqual({ ok: true, version: 2 });
    // The profile write committed; only the bookkeeping copy stayed behind.
    expect((await resumeOf(personId)).basics.name).toBe("Taro Candidate");
    expect(await authNameOf(personId)).toBe("");
    updateUserSpy.mockRestore();
  });
});

/**
 * Rewrite input validation precedes every LLM call. Invalid inputs return 400,
 * limiter refusals return 429, provider failures return 502, and successful
 * suggestions persist no profile version.
 */
describe("_action=rewrite-field", () => {
  beforeEach(() => {
    rewriteTextMock.mockReset();
    rateLimitMock.mockReset();
    rateLimitMock.mockResolvedValue(true);
  });

  it("beautify success: { ok: true, text } and no persistence", async () => {
    const { cookie, personId } = await candidateSession();
    rewriteTextMock.mockResolvedValue({ kind: "rewritten", text: "Revised wording" });
    const result = await runIntent(cookie, {
      _action: "rewrite-field",
      kind: "beautify",
      field: "work.summary",
      text: "Original wording",
    });
    expect(result).toEqual({ ok: true, text: "Revised wording" });
    expect(rewriteTextMock).toHaveBeenCalledTimes(1);
    expect(rewriteTextMock.mock.calls[0]?.[0]).toMatchObject({
      kind: "beautify",
      field: "work.summary",
      text: "Original wording",
    });
    // Rewrite suggestions do not persist; the initial profile version remains unchanged.
    expect(await versionsOf(personId)).toEqual([1]);
  });

  it("one press lands one row on the daily LLM spend ledger's `rewrite` lane, a failing one too — the real seam with only its generator replaced", async () => {
    const { cookie } = await candidateSession();
    const actual = await vi.importActual<typeof import("../rewrite.server")>("../rewrite.server");
    const fields = {
      _action: "rewrite-field",
      kind: "beautify",
      field: "work.summary",
      text: "Original wording",
    };
    rewriteTextMock.mockImplementation((input) =>
      actual.rewriteText(input, { generate: (async () => ({ text: "Revised wording" })) as never }),
    );
    expect(await runIntent(cookie, fields)).toEqual({ ok: true, text: "Revised wording" });
    expect(await llmSpendByLaneForDay(getDb(), new Date())).toEqual([
      { lane: "rewrite", count: 1 },
    ]);

    rewriteTextMock.mockImplementation((input) =>
      actual.rewriteText(input, {
        generate: (async () => {
          throw new Error("provider down");
        }) as never,
      }),
    );
    expect(statusOf(await runIntent(cookie, fields))).toBe(502);
    expect(await llmSpendByLaneForDay(getDb(), new Date())).toEqual([
      { lane: "rewrite", count: 2 },
    ]);

    // A press the gate refuses before the seam (an unknown field) spends nothing.
    expect(statusOf(await runIntent(cookie, { ...fields, field: "basics.label" }))).toBe(400);
    expect(await llmSpendByLaneForDay(getDb(), new Date())).toEqual([
      { lane: "rewrite", count: 2 },
    ]);
  });

  it("beautify success for basics.summary: the self-introduction is in the vocabulary", async () => {
    const { cookie, personId } = await candidateSession();
    rewriteTextMock.mockResolvedValue({ kind: "rewritten", text: "Polished introduction" });
    const result = await runIntent(cookie, {
      _action: "rewrite-field",
      kind: "beautify",
      field: "basics.summary",
      text: "I am an engineer.",
    });
    expect(result).toEqual({ ok: true, text: "Polished introduction" });
    expect(rewriteTextMock.mock.calls[0]?.[0]).toMatchObject({
      kind: "beautify",
      field: "basics.summary",
      text: "I am an engineer.",
    });
    // Rewrite suggestions do not persist; the initial profile version remains unchanged.
    expect(await versionsOf(personId)).toEqual([1]);
  });

  it("limiter refusal → 429 with an error message, LLM not called", async () => {
    const { cookie, personId } = await candidateSession();
    rateLimitMock.mockResolvedValue(false);
    const result = await runIntent(cookie, {
      _action: "rewrite-field",
      kind: "beautify",
      field: "work.summary",
      text: "t",
    });
    expect(statusOf(result)).toBe(429);
    expect((result as { data: { error: string } }).data.error).not.toBe("");
    // The bucket is the PERSON — a candidate carries no organization.
    expect(rateLimitMock).toHaveBeenCalledWith(personId);
    expect(rewriteTextMock).not.toHaveBeenCalled();
  });

  it("returns 502 without crashing on LLM failures including missing keys", async () => {
    const { cookie } = await candidateSession();
    rewriteTextMock.mockRejectedValue(new Error("no key"));
    const result = await runIntent(cookie, {
      _action: "rewrite-field",
      kind: "beautify",
      field: "work.summary",
      text: "t",
    });
    expect(statusOf(result)).toBe(502);
    expect((result as { data: { error: string } }).data.error).not.toBe("");
  });

  it("returns a fact-needed question without persisting a profile version", async () => {
    const { cookie, personId } = await candidateSession();
    rewriteTextMock.mockResolvedValue({
      kind: "fact_needed",
      question: "The original text has no figure. Do you know the improvement rate?",
    });
    const result = await runIntent(cookie, {
      _action: "rewrite-field",
      kind: "instructed",
      field: "work.summary",
      text: "Original text",
      instruction: "Add figures",
    });
    expect(result).toEqual({
      ok: true,
      factNeeded: true,
      question: "The original text has no figure. Do you know the improvement rate?",
    });
    expect(await versionsOf(personId)).toEqual([1]);
  });

  it("falls back to the catalog question when fact-needed returns an empty question", async () => {
    const { cookie } = await candidateSession();
    rewriteTextMock.mockResolvedValue({ kind: "fact_needed", question: "" });
    const result = await runIntent(cookie, {
      _action: "rewrite-field",
      kind: "instructed",
      field: "work.summary",
      text: "Original text",
      instruction: "Add figures",
    });
    expect(result).toMatchObject({ ok: true, factNeeded: true });
    const question = (result as { question: string }).question;
    expect(question).not.toBe("");
    // The request carries no locale signal, so i18nextMiddleware resolves
    // en (cookie > Accept-Language > en) — pin the en catalog value itself
    // rather than a hardcoded string.
    expect(question).toBe(enRewrite.factAsk.fallbackQuestion);
  });
});

/** Run the profile loader exactly as the router would (real i18n middleware). */
async function runLoader(cookie: string): Promise<Awaited<ReturnType<typeof loader>>> {
  const request = new Request("http://localhost/profile", { headers: { cookie } });
  const context = new RouterContextProvider();
  let result: Awaited<ReturnType<typeof loader>> | undefined;
  await i18nextMiddleware({ request, context, params: {} } as never, async () => {
    result = await loader({ request, context, params: {} } as unknown as Parameters<
      typeof loader
    >[0]);
    return new Response(null);
  });
  if (result === undefined) throw new Error("loader returned nothing");
  return result;
}

describe("verified contact projection (D-048)", () => {
  /** The verified number, planted directly — the loader reads the gate, not the enrolment lane. */
  async function plantPhone(personId: string, contactUse: boolean): Promise<void> {
    await t.db
      .update(persons)
      .set({ phone: "+819012345678", phoneContactUse: contactUse })
      .where(eq(persons.id, personId));
  }

  it("shows the formatted contact number and exact sign-in email", async () => {
    const { cookie, personId } = await candidateSession();
    await plantPhone(personId, true);
    const view = await runLoader(cookie);
    const [person] = await t.db
      .select({ email: persons.email })
      .from(persons)
      .where(eq(persons.id, personId));
    expect(view.contacts).toEqual({ email: person?.email, phone: "+81 9012345678" });
  });

  it("excludes authentication-only numbers and matches sharing even without SMS configured (D-014)", async () => {
    const { cookie, personId } = await candidateSession();
    await plantPhone(personId, false);
    const view = await runLoader(cookie);
    expect(view.contacts.phone).toBeNull();
    expect(view.contacts.email).not.toBeNull();
  });

  it("keeps email and phone keys out of profile.basics", async () => {
    const { cookie, personId } = await candidateSession();
    await plantPhone(personId, true);
    const view = await runLoader(cookie);
    expect(view.profile.basics).not.toHaveProperty("email");
    expect(view.profile.basics).not.toHaveProperty("phone");
  });
});

describe("retirement of organization field settings", () => {
  it("returns 200 and allows profile saves with no organizations", async () => {
    const { cookie, personId } = await candidateSession();
    // Drop every employer AFTER sign-up: an empty market is a normal state,
    // and the person's own surfaces do not depend on one existing.
    await t.db.delete(organizations);

    const view = await runLoader(cookie);
    expect(view.profile.schemaVersion).toBeDefined();

    const saved = await runIntent(cookie, {
      _action: "upsert-entry",
      section: "work",
      index: "0",
      entry: JSON.stringify({ name: "Independent Company", position: "Engineer" }),
      expectedVersion: "1",
    });
    expect(statusOf(saved)).toBeUndefined();
    expect((await resumeOf(personId)).work).toHaveLength(1);
    expect(await versionsOf(personId)).toEqual([1, 2]);
  });
});

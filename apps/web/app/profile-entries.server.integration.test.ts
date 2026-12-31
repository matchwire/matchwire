import {
  closeDb,
  createCandidateProfile,
  erasePerson,
  getCandidateProfile,
  getDb,
  organizations,
} from "@matchwire/db";
import { createTestDb, type TestDb, truncateAll } from "@matchwire/db/testing";
import { CANDIDATE_PROFILE_VERSION } from "@matchwire/schema";
import { sql } from "drizzle-orm";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { applyEntryChange } from "./profile-entries.server";
import { loadProfile } from "./profile.server";

/**
 * When a person vanishes between the caller's read and the choke-point write,
 * `applyEntryChange` must translate the missing-person error to
 * `{ signedOut: true }` instead of returning an uncaught 500. Only `loadProfile`
 * is mocked to supply the stale read; the write path runs against the real DB.
 */
vi.mock("./profile.server", async (importOriginal) => {
  const actual = await importOriginal<typeof import("./profile.server")>();
  return { ...actual, loadProfile: vi.fn(actual.loadProfile) };
});
/** erasePerson requires non-DB edges; this suite is not about them. */
const noopErasureEdges = {
  deleteStoredObjects: async () => {},
};

const loadProfileMock = vi.mocked(loadProfile);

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
  // One organization exists so the world is realistic; nothing candidate-side reads it.
  await t.db.insert(organizations).values({ name: "organization A" });
  loadProfileMock.mockClear();
});

describe("applyEntryChange — person vanished mid-save", () => {
  it("returns { signedOut: true } when the person is erased between the read and the choke write", async () => {
    const { personId } = await createCandidateProfile(getDb(), {
      resume: {
        schemaVersion: CANDIDATE_PROFILE_VERSION,
        basics: { name: "Taro Candidate" },
      },
    });
    const record = await getCandidateProfile(getDb(), personId);
    if (record === null) throw new Error("profile missing right after creation");

    // The person disappears AFTER the caller's read: serve that stale record
    // from loadProfile, then erase for real before the write reaches the choke.
    loadProfileMock.mockResolvedValueOnce(record);
    await erasePerson(getDb(), personId, noopErasureEdges);

    const outcome = await applyEntryChange(
      personId,
      { kind: "upsert", section: "skills", index: 0, entry: { name: "TypeScript" }, insert: false },
      record.version,
    );

    expect(outcome).toEqual({ signedOut: true });
  });
});

describe("applyEntryChange preserves hidden fields in three additional sections", () => {
  it("preserves hidden prose and other sections when editing only the two visible fields", async () => {
    const { personId } = await createCandidateProfile(getDb(), {
      resume: {
        schemaVersion: CANDIDATE_PROFILE_VERSION,
        basics: { name: "Taro Candidate" },
        publications: [
          {
            name: "Old publication",
            summary: "Publication summary",
            url: "https://example.com/pub",
            provenance: "provided",
          },
        ],
        projects: [
          {
            name: "Old project",
            description: "project description",
            url: "https://example.com/app",
            provenance: "provided",
          },
        ],
        volunteer: [
          {
            organization: "Old organization",
            summary: "volunteer summary",
            url: "https://example.com/npo",
            provenance: "provided",
          },
        ],
        awards: [{ title: "Existing award", awarder: "Existing issuer", provenance: "provided" }],
      },
    });

    let version = 1;
    for (const change of [
      {
        section: "publications" as const,
        entry: { name: "New release", url: "https://example.com/pub-new" },
      },
      {
        section: "projects" as const,
        entry: { name: "New project", url: "https://example.com/app-new" },
      },
      {
        section: "volunteer" as const,
        entry: { organization: "New organization", url: "https://example.com/npo-new" },
      },
    ]) {
      const outcome = await applyEntryChange(
        personId,
        { kind: "upsert", section: change.section, index: 0, entry: change.entry, insert: false },
        version,
      );
      if (!("ok" in outcome))
        throw new Error(`unexpected save outcome: ${JSON.stringify(outcome)}`);
      version = outcome.version;
    }

    const record = await getCandidateProfile(getDb(), personId);
    expect(record?.resume.publications?.[0]).toMatchObject({
      name: "New release",
      summary: "Publication summary",
      url: "https://example.com/pub-new",
    });
    expect(record?.resume.projects?.[0]).toMatchObject({
      name: "New project",
      description: "project description",
      url: "https://example.com/app-new",
    });
    expect(record?.resume.volunteer?.[0]).toMatchObject({
      organization: "New organization",
      summary: "volunteer summary",
      url: "https://example.com/npo-new",
    });
    expect(record?.resume.awards).toEqual([
      { title: "Existing award", awarder: "Existing issuer", provenance: "provided" },
    ]);
  });
});

/**
 * Value-addressed, idempotent deletes: the snapshot (deep equality) selects
 * the target on the initial apply AND on the conflict-retry rebase, so
 * consecutive same-section deletes land instead of colliding on stale
 * indices, and a delete whose target is already gone is a version-preserving
 * noop success.
 */
describe("applyEntryChange value addressing and idempotent removal", () => {
  const work = (position: string) => ({
    name: "Company A",
    position,
    provenance: "provided" as const,
  });

  async function seedWork(entries: Array<ReturnType<typeof work>>): Promise<string> {
    const { personId } = await createCandidateProfile(getDb(), {
      resume: {
        schemaVersion: CANDIDATE_PROFILE_VERSION,
        basics: { name: "Taro Candidate" },
        work: entries,
      },
    });
    return personId;
  }

  async function workPositions(personId: string): Promise<string[]> {
    const record = await getCandidateProfile(getDb(), personId);
    if (record === null) throw new Error("profile missing");
    return (record.resume.work ?? []).map((entry) => entry.position ?? "");
  }

  async function versionRows(personId: string): Promise<number[]> {
    const rows = await t.db.execute(
      sql`SELECT version FROM profile_versions WHERE person_id = ${personId} ORDER BY version`,
    );
    return rows.rows.map((row) => Number(row.version));
  }

  const deleteAt = (personId: string, index: number, position: string, expectedVersion: number) =>
    applyEntryChange(
      personId,
      { kind: "delete", section: "work", index, snapshot: work(position) },
      expectedVersion,
    );

  it("AC1: rebases the second of two stale edits in one section by value and applies both", async () => {
    const personId = await seedWork([work("W0"), work("W1")]);
    expect(await deleteAt(personId, 0, "W0", 1)).toEqual({ ok: true, version: 2 });
    // The second delete still carries the version the CLIENT read (1).
    expect(await deleteAt(personId, 1, "W1", 1)).toEqual({ ok: true, version: 3 });
    expect(await workPositions(personId)).toEqual([]);
    expect(await versionRows(personId)).toEqual([1, 2, 3]);
  });

  it("AC2: applies three edits from v1 to the same section as v2 through v4", async () => {
    const personId = await seedWork([work("W0"), work("W1"), work("W2")]);
    expect(await deleteAt(personId, 0, "W0", 1)).toEqual({ ok: true, version: 2 });
    expect(await deleteAt(personId, 1, "W1", 1)).toEqual({ ok: true, version: 3 });
    expect(await deleteAt(personId, 2, "W2", 1)).toEqual({ ok: true, version: 4 });
    expect(await workPositions(personId)).toEqual([]);
    expect(await versionRows(personId)).toEqual([1, 2, 3, 4]);
  });

  it("AC3: deleting twice succeeds without a second write or version change", async () => {
    const personId = await seedWork([work("W0"), work("W1")]);
    expect(await deleteAt(personId, 0, "W0", 1)).toEqual({ ok: true, version: 2 });
    expect(await deleteAt(personId, 0, "W0", 1)).toEqual({ ok: true, version: 2, noop: true });
    expect(await workPositions(personId)).toEqual(["W1"]);
    expect(await versionRows(personId)).toEqual([1, 2]);
  });

  it("AC4: treats removal of an externally edited entry as a successful no-op", async () => {
    const personId = await seedWork([work("W0")]);
    const edited = await applyEntryChange(
      personId,
      { kind: "upsert", section: "work", index: 0, entry: work("W0-edited"), insert: false },
      1,
    );
    expect(edited).toEqual({ ok: true, version: 2 });
    // The stale snapshot no longer matches anything: the delete-guard holds.
    expect(await deleteAt(personId, 0, "W0", 2)).toEqual({ ok: true, version: 2, noop: true });
    expect(await workPositions(personId)).toEqual(["W0-edited"]);
    expect(await versionRows(personId)).toEqual([1, 2]);
  });

  it("AC5: selects the nearest duplicate index and breaks ties by lower index", async () => {
    const nearTail = await seedWork([work("A"), work("B"), work("A")]);
    expect(await deleteAt(nearTail, 2, "A", 1)).toEqual({ ok: true, version: 2 });
    expect(await workPositions(nearTail)).toEqual(["A", "B"]);

    const nearHead = await seedWork([work("A"), work("B"), work("A")]);
    expect(await deleteAt(nearHead, 0, "A", 1)).toEqual({ ok: true, version: 2 });
    expect(await workPositions(nearHead)).toEqual(["B", "A"]);
  });

  it("AC6: resolves shifted indices by value identically on first application and rebase", async () => {
    const personId = await seedWork([work("A"), work("B")]);
    expect(await deleteAt(personId, 1, "A", 1)).toEqual({ ok: true, version: 2 });
    expect(await workPositions(personId)).toEqual(["B"]);
  });
});

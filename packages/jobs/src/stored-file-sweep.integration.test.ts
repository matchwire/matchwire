import {
  closeDb,
  createImportSources,
  createJobPosting,
  createOrgImportSources,
  deleteDraftJob,
  deleteImportSource,
  deleteOrgImportSource,
  erasePerson,
  organizations,
  persons,
  profileImportSources,
  setPersonAvatarRef,
} from "@matchwire/db";
import { createTestDb, first, type TestDb, truncateAll } from "@matchwire/db/testing";
import {
  CANDIDATE_PROFILE_VERSION,
  type CandidateProfile,
  JOB_POSTING_VERSION,
} from "@matchwire/schema";
import { STORED_FILE_COLUMNS, type StoredFileColumn } from "@matchwire/storage";
import { eq } from "drizzle-orm";
import type { JobHelpers } from "graphile-worker";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { STORED_FILE_SWEEP_TASK } from "./stored-file-sweep";
import { taskList } from "./tasks";

// An object store in memory behind the real module's names, so the registered
// task runs whole against a real database and deletes no real object.
const store = vi.hoisted(() => ({
  objects: new Map<string, Date>(),
  /** Runs after the last listing has been taken. */
  afterListing: undefined as (() => Promise<void>) | undefined,
}));
vi.mock("@matchwire/storage", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@matchwire/storage")>()),
  isStorageConfigured: () => true,
  listFiles: async (prefix: string) => {
    const files = [...store.objects]
      .filter(([key]) => key.startsWith(prefix))
      .map(([key, lastModified]) => ({ key, lastModified }));
    if (prefix === "avatars/") await store.afterListing?.();
    return { files };
  },
  deleteFile: async (key: string) => {
    store.objects.delete(key);
  },
}));

let t: TestDb;
let savedDatabaseUrl: string | undefined;
let personId: string;
let organizationId: string;

beforeAll(async () => {
  t = await createTestDb();
  // The task body reaches the database through `getDb()`; point it at this file's clone.
  savedDatabaseUrl = process.env.DATABASE_URL;
  process.env.DATABASE_URL = t.url;
  await closeDb();
});
afterAll(async () => {
  await closeDb();
  if (savedDatabaseUrl === undefined) delete process.env.DATABASE_URL;
  else process.env.DATABASE_URL = savedDatabaseUrl;
  await t.drop();
});
beforeEach(async () => {
  await truncateAll(t.db);
  store.objects.clear();
  store.afterListing = undefined;
  vi.stubEnv("NODE_ENV", "production");
  personId = await insertPerson();
  organizationId = first(
    await t.db.insert(organizations).values({ name: "Hiring Company" }).returning(),
  ).id;
});
afterEach(() => {
  vi.unstubAllEnvs();
});

async function insertPerson(): Promise<string> {
  const resume: CandidateProfile = {
    schemaVersion: CANDIDATE_PROFILE_VERSION,
    basics: { name: "Test Person" },
  };
  return first(await t.db.insert(persons).values({ name: "Test Person", resume }).returning()).id;
}

/** Puts a file in the store that was uploaded two days ago. */
function stored(key: string): string {
  store.objects.set(key, new Date(Date.now() - 48 * 60 * 60 * 1000));
  return key;
}

async function importRow(ref: string, thumbnailRef: string | null = null): Promise<string> {
  const row = first(
    await createImportSources(t.db, {
      personId,
      sources: [{ kind: "file_document", ref, label: "resume.pdf" }],
      thumbnails: true,
    }),
  );
  await t.db
    .update(profileImportSources)
    .set({ thumbnailRef })
    .where(eq(profileImportSources.id, row.id));
  return row.id;
}

/** Registers one uploaded company document; returns its row's id. */
async function companyRow(ref: string, jobId: string | null = null): Promise<string> {
  const created = await createOrgImportSources(
    t.db,
    { organizationId },
    { jobId, sources: [{ kind: "file_document", ref, label: "deck.pdf" }] },
  );
  return first(created).id;
}

/** Creates a job draft; returns its id. */
async function jobDraft(): Promise<string> {
  const { jobId } = await createJobPosting(
    t.db,
    { organizationId },
    {
      posting: {
        schemaVersion: JOB_POSTING_VERSION,
        title: "Founding Engineer",
        description: "Build the product.",
        hiringOrganization: { name: "Hiring Company" },
      },
    },
  );
  return jobId;
}

/** For each declared column, the folder of its files and how a row comes to name one. */
const NAMED_BY: Record<
  StoredFileColumn,
  { folder: () => string; name: (key: string) => Promise<unknown> }
> = {
  "persons.avatar_ref": {
    folder: () => `avatars/${personId}`,
    name: (key) => t.db.update(persons).set({ avatarRef: key }).where(eq(persons.id, personId)),
  },
  "persons.avatar_display_ref": {
    folder: () => `avatars/${personId}`,
    name: (key) =>
      t.db.update(persons).set({ avatarDisplayRef: key }).where(eq(persons.id, personId)),
  },
  "profile_import_sources.ref": {
    folder: () => `imports/${personId}`,
    name: (key) => importRow(key),
  },
  "profile_import_sources.thumbnail_ref": {
    folder: () => `imports/${personId}/thumbnails`,
    name: (key) => importRow("https://example.com/profile", key),
  },
  "organization_import_sources.ref": {
    folder: () => `imports/org/${organizationId}`,
    name: (key) => companyRow(key),
  },
};

async function runTask(): Promise<{ info: string[]; warn: string[] }> {
  const lines = { info: [] as string[], warn: [] as string[] };
  const task = taskList[STORED_FILE_SWEEP_TASK];
  if (task === undefined) throw new Error(`${STORED_FILE_SWEEP_TASK} not in taskList`);
  await task({}, {
    logger: {
      info: (line: string) => lines.info.push(line),
      warn: (line: string) => lines.warn.push(line),
    },
  } as unknown as JobHelpers);
  return lines;
}

const left = (): string[] => [...store.objects.keys()].sort();

describe("storage:sweep_unnamed_files over a real database", () => {
  it.each(STORED_FILE_COLUMNS)(
    "keeps the file that %s names, and deletes the unnamed file beside it",
    async (column) => {
      const { folder, name } = NAMED_BY[column];
      const named = stored(`${folder()}/named-1a2b3c4d.jpg`);
      stored(`${folder()}/unnamed-5e6f7a8b.jpg`);
      await name(named);

      const lines = await runTask();

      expect(left()).toEqual([named]);
      expect(lines).toEqual({
        info: [`${STORED_FILE_SWEEP_TASK} listed=2 deleted=1 failed=0`],
        warn: [],
      });
    },
  );

  it("deletes a replaced photo and its display copy, and keeps the new photo", async () => {
    const oldPhoto = stored(`avatars/${personId}/avatar-11111111.jpg`);
    const oldDisplay = stored(`avatars/${personId}/display-11111111.jpg`);
    await t.db
      .update(persons)
      .set({ avatarRef: oldPhoto, avatarDisplayRef: oldDisplay })
      .where(eq(persons.id, personId));
    await runTask();
    expect(left()).toEqual([oldPhoto, oldDisplay].sort());

    const newPhoto = stored(`avatars/${personId}/avatar-22222222.jpg`);
    await setPersonAvatarRef(t.db, { personId, avatarRef: newPhoto });
    await runTask();
    expect(left()).toEqual([newPhoto]);
  });

  it("deletes the thumbnail of a removed document while the person still has an account", async () => {
    const original = stored(`imports/${personId}/resume-11111111.pdf`);
    const thumbnail = stored(`imports/${personId}/thumbnails/page-11111111.png`);
    const id = await importRow(original, thumbnail);
    await runTask();
    expect(left()).toEqual([original, thumbnail].sort());

    await deleteImportSource(t.db, { personId, sourceId: id });
    await runTask();
    expect(left()).toEqual([]);
  });

  it("deletes a photo and the documents whose save never reached a row", async () => {
    stored(`avatars/${personId}/avatar-11111111.jpg`);
    stored(`imports/${personId}/resume-11111111.pdf`);
    stored(`imports/org/${organizationId}/deck-11111111.pdf`);
    await runTask();
    expect(left()).toEqual([]);
  });

  it("deletes what a removed company document and a deleted job draft left behind, and keeps another job's file", async () => {
    const [draft, otherJob] = [await jobDraft(), await jobDraft()];
    const removed = stored(`imports/org/${organizationId}/removed-11111111.pdf`);
    const ofDraft = stored(`imports/org/${organizationId}/draft-22222222.pdf`);
    const ofOtherJob = stored(`imports/org/${organizationId}/other-33333333.pdf`);
    const sourceId = await companyRow(removed);
    await companyRow(ofDraft, draft);
    await companyRow(ofOtherJob, otherJob);
    await runTask();
    expect(left()).toEqual([removed, ofDraft, ofOtherJob].sort());

    await deleteOrgImportSource(t.db, { organizationId }, { jobId: null, sourceId });
    await deleteDraftJob(
      t.db,
      { organizationId },
      { side: "staff", personId: null },
      { jobId: draft, expectedVersion: 1 },
    );
    await runTask();
    expect(left()).toEqual([ofOtherJob]);
  });

  it("deletes what an erased person left behind, under the older keys too", async () => {
    const other = await insertPerson();
    stored(`avatars/${other}/avatar-11111111.jpg`);
    stored(`imports/${other}/resume-11111111.pdf`);
    stored(`imports/${organizationId}/${other}/resume-22222222.pdf`);
    stored(`imports/${organizationId}/${other}/thumbnails/page-22222222.png`);
    const company = stored(`imports/org/${organizationId}/deck-33333333.pdf`);
    await companyRow(company);
    await erasePerson(t.db, other, { deleteStoredObjects: async () => {} });

    await runTask();
    expect(left()).toEqual([company]);
  });

  it("keeps a file that a save names after the store was listed", async () => {
    const photo = stored(`avatars/${personId}/avatar-11111111.jpg`);
    const document = stored(`imports/${personId}/resume-11111111.pdf`);
    const company = stored(`imports/org/${organizationId}/deck-11111111.pdf`);
    store.afterListing = async () => {
      await setPersonAvatarRef(t.db, { personId, avatarRef: photo });
      await importRow(document);
      await companyRow(company);
    };
    await runTask();
    expect(left()).toEqual([photo, document, company].sort());
  });

  it("deletes nothing and warns when persons holds no row", async () => {
    const photo = stored(`avatars/${personId}/avatar-11111111.jpg`);
    await truncateAll(t.db);
    const lines = await runTask();
    expect(left()).toEqual([photo]);
    expect(lines).toEqual({
      info: [],
      warn: [`${STORED_FILE_SWEEP_TASK} deleted nothing: persons holds no row`],
    });
  });
});

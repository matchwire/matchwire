import { format } from "node:util";
import {
  createImportSources,
  createOrgImportSources,
  jobs,
  organizationImportSources,
  organizations,
  persons,
  profileImportSources,
} from "@matchwire/db";
import { createTestDb, first, type TestDb, truncateAll } from "@matchwire/db/testing";
import {
  CANDIDATE_PROFILE_VERSION,
  type CandidateProfile,
  JOB_POSTING_VERSION,
  type JobPosting,
  PROCESS_IMPORT_SOURCE_MAX_ATTEMPTS,
  PROCESS_IMPORT_SOURCE_TASK,
  PROCESS_ORG_IMPORT_SOURCE_MAX_ATTEMPTS,
  PROCESS_ORG_IMPORT_SOURCE_TASK,
  processImportSourceEnvelope,
  processOrgImportSourceEnvelope,
} from "@matchwire/schema";
import { APICallError, RetryError } from "ai";
import { sql } from "drizzle-orm";
import { runOnce, type Task } from "graphile-worker";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { processImportSource } from "./process-import-source";
import { processOrgImportSource } from "./process-org-import-source";
import { readQueueLastErrors } from "./testing/queue-drain";

/**
 * What the import workers let out when the provider is busy (real database
 * and a real queue pass; the model seam is replaced, so nothing is dialed):
 * the seam throws what the SDK throws once its own retries are used up on a
 * 429 whose wording quotes a key and the sent body, and the queue's
 * `last_error`, the worker's own output and the import row carry the closed
 * word and none of that wording.
 */

// Marks standing in for a provider's wording, a key and a line of the sent
// document. None is a credential.
const WORDING_MARK = "WORDMARK-not-a-provider-sentence";
const KEY_MARK = "KEYMARK-not-a-key";
const BODY_MARK = "BODYMARK-not-a-document-line";
const MARKS = [WORDING_MARK, KEY_MARK, BODY_MARK];
const SENTENCE = "import source: extraction unavailable (provider_429)";

const busyProvider = async (): Promise<never> => {
  const wording = `${WORDING_MARK} key ${KEY_MARK} sent ${BODY_MARK}`;
  const refused = () =>
    new APICallError({
      url: "http://127.0.0.1/v1/messages",
      requestBodyValues: { prompt: BODY_MARK },
      responseBody: JSON.stringify({ type: "error", error: { message: wording } }),
      message: wording,
      statusCode: 429,
      isRetryable: true,
    });
  throw new RetryError({
    message: `Failed after 3 attempts. Last error: ${wording}`,
    reason: "maxRetriesExceeded",
    errors: [refused(), refused(), refused()],
  });
};

let t: TestDb;
let written: string[];

beforeAll(async () => {
  t = await createTestDb();
});
afterAll(async () => {
  await t.drop();
});
beforeEach(async () => {
  await truncateAll(t.db);
  await t.db.execute(sql`DELETE FROM graphile_worker._private_jobs`);
  // Everything the process writes: the five console methods, rendered as the
  // console renders its arguments, and the chunks handed to both streams.
  written = [];
  for (const method of ["debug", "log", "info", "warn", "error"] as const) {
    vi.spyOn(console, method).mockImplementation((...parts: unknown[]) => {
      written.push(format(...parts));
    });
  }
  const chunk = (data: string | Uint8Array) => {
    written.push(typeof data === "string" ? data : Buffer.from(data).toString("utf8"));
    return true;
  };
  vi.spyOn(process.stdout, "write").mockImplementation(chunk);
  vi.spyOn(process.stderr, "write").mockImplementation(chunk);
});
afterEach(() => {
  vi.restoreAllMocks();
});

const marked = (texts: string[]) =>
  texts.filter((text) => MARKS.some((mark) => text.includes(mark)));

interface Tray {
  tray: string;
  taskName: string;
  /** Registers one pasted source — the row that enqueues the queue's job. */
  seed: () => Promise<void>;
  /** The production task's wrapping, on the test database and the busy seam. */
  task: Task;
  /** Runs the worker's function as the queue's last attempt would. */
  lastAttempt: () => Promise<void>;
  importRows: () => Promise<Array<{ status: string; error: string | null }>>;
}

const candidate: Tray = (() => {
  let sourceId = "";
  return {
    tray: "candidate",
    taskName: PROCESS_IMPORT_SOURCE_TASK,
    seed: async () => {
      const resume = { schemaVersion: CANDIDATE_PROFILE_VERSION, basics: { name: "Test Person" } };
      const person = first(
        await t.db
          .insert(persons)
          .values({ name: "Test Person", resume: resume as CandidateProfile })
          .returning(),
      );
      sourceId = first(
        await createImportSources(t.db, {
          personId: person.id,
          sources: [{ kind: "pasted_text", ref: "", label: "paste", content: BODY_MARK }],
        }),
      ).id;
    },
    task: async (rawPayload, helpers) => {
      await processImportSource(t.db, processImportSourceEnvelope.parse(rawPayload), {
        attempt: helpers.job.attempts,
        maxAttempts: helpers.job.max_attempts ?? PROCESS_IMPORT_SOURCE_MAX_ATTEMPTS,
        extractFragment: busyProvider,
      });
    },
    lastAttempt: () =>
      processImportSource(
        t.db,
        { sourceId },
        {
          attempt: PROCESS_IMPORT_SOURCE_MAX_ATTEMPTS,
          maxAttempts: PROCESS_IMPORT_SOURCE_MAX_ATTEMPTS,
          extractFragment: busyProvider,
        },
      ),
    importRows: () =>
      t.db
        .select({ status: profileImportSources.status, error: profileImportSources.error })
        .from(profileImportSources),
  };
})();

const employer: Tray = (() => {
  let organizationId = "";
  let sourceId = "";
  return {
    tray: "employer",
    taskName: PROCESS_ORG_IMPORT_SOURCE_TASK,
    seed: async () => {
      organizationId = first(
        await t.db.insert(organizations).values({ name: "organization" }).returning(),
      ).id;
      const posting = { schemaVersion: JOB_POSTING_VERSION, title: "Backend Engineer" };
      const job = first(
        await t.db
          .insert(jobs)
          .values({
            organizationId,
            title: posting.title,
            posting: posting as unknown as JobPosting,
          })
          .returning(),
      );
      sourceId = first(
        await createOrgImportSources(
          t.db,
          { organizationId },
          {
            jobId: job.id,
            sources: [{ kind: "pasted_text", ref: "", label: "paste", content: BODY_MARK }],
          },
        ),
      ).id;
    },
    task: async (rawPayload, helpers) => {
      await processOrgImportSource(t.db, processOrgImportSourceEnvelope.parse(rawPayload), {
        attempt: helpers.job.attempts,
        maxAttempts: helpers.job.max_attempts ?? PROCESS_ORG_IMPORT_SOURCE_MAX_ATTEMPTS,
        extractJobFragment: busyProvider,
      });
    },
    lastAttempt: () =>
      processOrgImportSource(
        t.db,
        { organizationId, sourceId },
        {
          attempt: PROCESS_ORG_IMPORT_SOURCE_MAX_ATTEMPTS,
          maxAttempts: PROCESS_ORG_IMPORT_SOURCE_MAX_ATTEMPTS,
          extractJobFragment: busyProvider,
        },
      ),
    importRows: () =>
      t.db
        .select({
          status: organizationImportSources.status,
          error: organizationImportSources.error,
        })
        .from(organizationImportSources),
  };
})();

describe.each([candidate, employer])("an import the busy provider failed ($tray tray)", (tray) => {
  it("reaches the queue's last_error and the worker's output as the closed word", async () => {
    await tray.seed();
    await runOnce({ connectionString: t.url, concurrency: 1 }, { [tray.taskName]: tray.task });

    const lastErrors = await readQueueLastErrors(t.db);
    expect(lastErrors).toEqual([SENTENCE]);
    expect(marked(written)).toEqual([]);
    expect(written.some((text) => text.includes("Failed task") && text.includes(SENTENCE))).toBe(
      true,
    );
  });

  it("on the last attempt leaves the import row failed as extraction_unavailable", async () => {
    await tray.seed();
    await tray.lastAttempt();
    expect(await tray.importRows()).toEqual([
      { status: "failed", error: "extraction_unavailable" },
    ]);
    expect(marked(written)).toEqual([]);
  });
});

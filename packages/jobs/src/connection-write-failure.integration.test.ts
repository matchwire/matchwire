import { format } from "node:util";
import type { ConnectorFetchFn } from "@matchwire/connectors";
import {
  createOrgImportSources,
  jobs,
  organizationImportSources,
  organizations,
  upsertOrgSourceConnection,
} from "@matchwire/db";
import {
  createTestDb,
  first,
  type TestDb,
  truncateAll,
  whileAccessTokenRefused,
} from "@matchwire/db/testing";
import {
  JOB_POSTING_VERSION,
  jobImportFragmentSchema,
  type JobPosting,
  PROCESS_ORG_IMPORT_SOURCE_MAX_ATTEMPTS,
  PROCESS_ORG_IMPORT_SOURCE_TASK,
  processOrgImportSourceEnvelope,
} from "@matchwire/schema";
import { sql } from "drizzle-orm";
import { runOnce, type Task } from "graphile-worker";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { processOrgImportSource } from "./process-org-import-source";
import { readQueueLastErrors } from "./testing/queue-drain";

/**
 * What the import worker lets out when the save of a refreshed token fails
 * (real database and a real queue pass, fake provider — nothing is dialed):
 * the provider hands back a fake token, a temporary CHECK refuses the row
 * that would hold it, and the queue's `last_error`, the worker's own output
 * and the import row carry no token. The worker's code is untouched by this
 * rule — the choke's error is what it rethrows.
 */

const FAKE_TOKEN_NOT_A_CREDENTIAL = "FAKE-TEST-TOKEN.not-a-real-credential";
const TOKEN_URL = "https://oauth2.googleapis.com/token";

let t: TestDb;
let organizationId: string;
let sourceId: string;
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
  organizationId = first(
    await t.db.insert(organizations).values({ name: "organization" }).returning(),
  ).id;
  const posting = { schemaVersion: JOB_POSTING_VERSION, title: "Backend Engineer" };
  const job = first(
    await t.db
      .insert(jobs)
      .values({ organizationId, title: posting.title, posting: posting as unknown as JobPosting })
      .returning(),
  );
  sourceId = first(
    await createOrgImportSources(
      t.db,
      { organizationId },
      {
        jobId: job.id,
        sources: [{ kind: "google_drive_file", ref: "file-1", label: "Job posting" }],
      },
    ),
  ).id;
  vi.stubEnv("MW_CONNECTOR_GOOGLE_DRIVE_CLIENT_ID", "test-drive-client");
  vi.stubEnv("MW_CONNECTOR_GOOGLE_DRIVE_CLIENT_SECRET", "test-drive-secret");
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
  vi.unstubAllEnvs();
});

const leaked = (texts: string[]) =>
  texts.filter((text) => text.includes(FAKE_TOKEN_NOT_A_CREDENTIAL));

/**
 * Mints the fake token at the token endpoint and refuses the stored one
 * everywhere else; a call on the minted token is served a readable file, so
 * only the failed save stands between the row and a draft.
 */
const provider: ConnectorFetchFn = async (url, init) => {
  const refused = (init.headers.authorization ?? "").includes("stored-access");
  const body =
    url === TOKEN_URL
      ? { access_token: FAKE_TOKEN_NOT_A_CREDENTIAL, expires_in: 3600 }
      : url.includes("fields=")
        ? { name: "Job posting.txt", mimeType: "text/plain", size: "12" }
        : "Job posting text";
  const text = typeof body === "string" ? body : JSON.stringify(body);
  return {
    status: refused ? 401 : 200,
    headers: { get: () => null },
    text: async () => text,
    arrayBuffer: async () => new TextEncoder().encode(text).buffer as ArrayBuffer,
  };
};

const fragment = jobImportFragmentSchema.parse({
  skillsRequired: ["Experience closing monthly accounts independently"],
});

const connect = (expiresIn: number) =>
  upsertOrgSourceConnection(
    t.db,
    { organizationId },
    {
      provider: "google_drive",
      accessToken: "stored-access",
      refreshToken: "stored-refresh",
      accessTokenExpiresAt: new Date(Date.now() + expiresIn),
      accountLabel: "recruiting@example.com",
    },
  );

const whileRefused = <T>(run: () => Promise<T>) =>
  whileAccessTokenRefused(
    t.db,
    "organization_source_connections",
    FAKE_TOKEN_NOT_A_CREDENTIAL,
    run,
  );

describe.each([
  { entrance: "an expired token", expiresIn: -1_000 },
  { entrance: "a 401 on the stored token", expiresIn: 3_600_000 },
])("a failed save of a refreshed token ($entrance)", ({ expiresIn }) => {
  it("reaches the queue's last_error and the worker's output without the token", async () => {
    await connect(expiresIn);
    // The production task's wrapping, on the test database and the fake provider;
    // the queue row is the one registering the source enqueued.
    const task: Task = async (rawPayload, helpers) => {
      await processOrgImportSource(t.db, processOrgImportSourceEnvelope.parse(rawPayload), {
        attempt: helpers.job.attempts,
        maxAttempts: helpers.job.max_attempts ?? PROCESS_ORG_IMPORT_SOURCE_MAX_ATTEMPTS,
        connectorFetchImpl: provider,
        extractJobFragment: async () => fragment,
      });
    };
    await whileRefused(() =>
      runOnce(
        { connectionString: t.url, concurrency: 1 },
        { [PROCESS_ORG_IMPORT_SOURCE_TASK]: task },
      ),
    );

    const lastErrors = await readQueueLastErrors(t.db);
    expect(lastErrors).toHaveLength(1);
    expect(leaked([...lastErrors, ...written])).toEqual([]);
    expect(lastErrors[0]).toContain(
      "import source: write to organization_source_connections failed, code 23514",
    );
    expect(lastErrors[0]).toContain("$1");
    expect(written.some((text) => text.includes("write to organization_source_connections"))).toBe(
      true,
    );
  });

  it("on the last attempt leaves the import row failed as extraction_failed, with no token in it", async () => {
    await connect(expiresIn);
    await whileRefused(() =>
      processOrgImportSource(
        t.db,
        { organizationId, sourceId },
        {
          attempt: PROCESS_ORG_IMPORT_SOURCE_MAX_ATTEMPTS,
          maxAttempts: PROCESS_ORG_IMPORT_SOURCE_MAX_ATTEMPTS,
          connectorFetchImpl: provider,
          extractJobFragment: async () => fragment,
        },
      ),
    );
    const rows = await t.db.select().from(organizationImportSources);
    // The save is ours, not the provider's: the shared word for an
    // unclassified failure, never the provider-failure word.
    expect(rows).toMatchObject([{ status: "failed", error: "extraction_failed" }]);
    expect(leaked([JSON.stringify(rows), ...written])).toEqual([]);
  });
});

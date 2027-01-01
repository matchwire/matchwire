import type { ConnectorFetchFn } from "@matchwire/connectors";
import {
  createOrgImportSources,
  getOrgSourceConnection,
  jobs,
  listOrgImportSources,
  markOrgSourceConnectionInvalid,
  organizations,
  upsertOrgSourceConnection,
} from "@matchwire/db";
import { createTestDb, first, type TestDb, truncateAll } from "@matchwire/db/testing";
import type { JobPosting, OrgImportSourceKind } from "@matchwire/schema";
import {
  computeJobImportReview,
  jobImportFragmentSchema,
  PROCESS_ORG_IMPORT_SOURCE_MAX_ATTEMPTS,
  JOB_POSTING_VERSION,
} from "@matchwire/schema";
import { sql } from "drizzle-orm";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import {
  processOrgImportSource,
  type ProcessOrgImportSourceDeps,
} from "./process-org-import-source";

/**
 * Connector rows (ADR-0148) against a real database with a fake provider
 * seam: Drive exports/downloads and Notion block flattens grow drafts through
 * the SAME contract as every other kind, the token lifecycle maps to the
 * closed failure vocabulary (`connector_unauthorized` on a dead grant, the
 * transient band on 5xx), and a drafted connector row rides the unchanged
 * four-quadrant fold with its pick-time label as attribution.
 */

let t: TestDb;
let organizationId: string;
let jobId: string;

const context = () => ({ organizationId });

const posting = {
  schemaVersion: JOB_POSTING_VERSION,
  title: "Backend Engineer",
  description: "",
} as unknown as JobPosting;

const jobFragment = jobImportFragmentSchema.parse({
  description: "### Business and product\nWe simplify month-end closing.",
  skillsRequired: ["Experience closing monthly accounts independently"],
  openQuestions: ["How often can I work remotely?"],
});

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
  jobId = first(
    await t.db.insert(jobs).values({ organizationId, title: posting.title, posting }).returning(),
  ).id;
  vi.stubEnv("MW_CONNECTOR_GOOGLE_DRIVE_CLIENT_ID", "test-drive-client");
  vi.stubEnv("MW_CONNECTOR_GOOGLE_DRIVE_CLIENT_SECRET", "test-drive-secret");
  vi.stubEnv("MW_CONNECTOR_NOTION_CLIENT_ID", "test-notion-client");
  vi.stubEnv("MW_CONNECTOR_NOTION_CLIENT_SECRET", "test-notion-secret");
});
afterEach(() => {
  vi.unstubAllEnvs();
});

async function seedSource(kind: OrgImportSourceKind, ref: string, label = ref) {
  const [row] = await createOrgImportSources(t.db, context(), {
    jobId,
    sources: [{ kind, ref, label }],
  });
  if (row === undefined) throw new Error("fixture");
  return row;
}

async function rowNow(id: string) {
  const rows = await listOrgImportSources(t.db, context(), { jobId });
  const row = rows.find((candidate) => candidate.id === id);
  if (row === undefined) throw new Error("row vanished");
  return row;
}

const connectDrive = (overrides: { accessTokenExpiresAt?: Date | null } = {}) =>
  upsertOrgSourceConnection(t.db, context(), {
    provider: "google_drive",
    accessToken: "ya29.live",
    refreshToken: "1//r",
    accessTokenExpiresAt: overrides.accessTokenExpiresAt ?? new Date(Date.now() + 3_600_000),
    accountLabel: "recruiting@example.com",
  });

const connectNotion = () =>
  upsertOrgSourceConnection(t.db, context(), {
    provider: "notion",
    accessToken: "secret_notion",
    accountLabel: "Recruiting workspace",
  });

interface FakeConnectorAnswer {
  status: number;
  body?: unknown;
  bytes?: Uint8Array;
}

function isKeyForUrl(candidate: string, url: string) {
  return candidate.endsWith("*") ? url.startsWith(candidate.slice(0, -1)) : url === candidate;
}

function fakeConnectorFetch(script: Record<string, FakeConnectorAnswer | Error>) {
  const calls: string[] = [];
  const impl: ConnectorFetchFn = async (url) => {
    calls.push(url);
    const key = Object.keys(script).find((candidate) => isKeyForUrl(candidate, url));
    const scripted = key === undefined ? undefined : script[key];
    if (scripted === undefined) throw new Error(`unscripted fetch: ${url}`);
    if (scripted instanceof Error) throw scripted;
    const text =
      typeof scripted.body === "string" ? scripted.body : JSON.stringify(scripted.body ?? {});
    return new Response(scripted.bytes ? new Uint8Array(scripted.bytes) : text, {
      status: scripted.status,
    });
  };
  return { impl, calls };
}

function deps(overrides: Partial<ProcessOrgImportSourceDeps> = {}): ProcessOrgImportSourceDeps {
  return {
    attempt: 1,
    maxAttempts: PROCESS_ORG_IMPORT_SOURCE_MAX_ATTEMPTS,
    extractJobFragment: async () => jobFragment,
    ...overrides,
  };
}

const driveMetaUrl = (id: string) =>
  `https://www.googleapis.com/drive/v3/files/${id}?fields=name,mimeType,size`;

describe("google_drive_file rows", () => {
  it("exports a native Google Doc and drafts it", async () => {
    await connectDrive();
    const source = await seedSource("google_drive_file", "file-1", "Job description");
    const { impl } = fakeConnectorFetch({
      [driveMetaUrl("file-1")]: {
        status: 200,
        body: { name: "Job description", mimeType: "application/vnd.google-apps.document" },
      },
      "https://www.googleapis.com/drive/v3/files/file-1/export?*": {
        status: 200,
        body: "The role improves monthly closing processes.",
      },
    });
    await processOrgImportSource(
      t.db,
      { organizationId, sourceId: source.id },
      deps({ connectorFetchImpl: impl }),
    );
    const row = await rowNow(source.id);
    expect(row.status).toBe("drafted");
    expect(row.draft?.fragment).toEqual(jobFragment);
  });

  it("downloads a document mime and reuses the stored-file text extractor", async () => {
    await connectDrive();
    const source = await seedSource("google_drive_file", "file-2", "Job posting.txt");
    const { impl } = fakeConnectorFetch({
      [driveMetaUrl("file-2")]: {
        status: 200,
        body: { name: "Job posting.txt", mimeType: "text/plain", size: "24" },
      },
      "https://www.googleapis.com/drive/v3/files/file-2?alt=media": {
        status: 200,
        body: "Plain text job description",
      },
    });
    await processOrgImportSource(
      t.db,
      { organizationId, sourceId: source.id },
      deps({ connectorFetchImpl: impl }),
    );
    expect((await rowNow(source.id)).status).toBe("drafted");
  });

  it("refuses an oversize file and an unimportable mime with the honest codes", async () => {
    await connectDrive();
    const big = await seedSource("google_drive_file", "file-big", "big.pdf");
    const oversize = fakeConnectorFetch({
      [driveMetaUrl("file-big")]: {
        status: 200,
        body: { name: "big.pdf", mimeType: "application/pdf", size: String(5 * 1024 * 1024) },
      },
    });
    await processOrgImportSource(
      t.db,
      { organizationId, sourceId: big.id },
      deps({ connectorFetchImpl: oversize.impl }),
    );
    expect(await rowNow(big.id)).toMatchObject({ status: "failed", error: "content_too_large" });

    // A native document has no size in its metadata, so only the read of the export measures it.
    const doc = await seedSource("google_drive_file", "file-doc", "Long document");
    const longExport = fakeConnectorFetch({
      [driveMetaUrl("file-doc")]: {
        status: 200,
        body: { name: "Long document", mimeType: "application/vnd.google-apps.document" },
      },
      "https://www.googleapis.com/drive/v3/files/file-doc/export?*": {
        status: 200,
        body: "a".repeat(2 * 1024 * 1024 + 1),
      },
    });
    await processOrgImportSource(
      t.db,
      { organizationId, sourceId: doc.id },
      deps({ connectorFetchImpl: longExport.impl }),
    );
    expect(await rowNow(doc.id)).toMatchObject({ status: "failed", error: "content_too_large" });

    const sheet = await seedSource("google_drive_file", "file-sheet", "Finances.xlsx");
    const unsupported = fakeConnectorFetch({
      [driveMetaUrl("file-sheet")]: {
        status: 200,
        body: { name: "Finances", mimeType: "application/vnd.google-apps.spreadsheet" },
      },
    });
    await processOrgImportSource(
      t.db,
      { organizationId, sourceId: sheet.id },
      deps({ connectorFetchImpl: unsupported.impl }),
    );
    expect(await rowNow(sheet.id)).toMatchObject({
      status: "failed",
      error: "unsupported_content_type",
    });
  });

  it("refreshes an expiring token, then continues", async () => {
    await connectDrive({ accessTokenExpiresAt: new Date(Date.now() + 1_000) });
    const source = await seedSource("google_drive_file", "file-3", "Job posting.txt");
    const { impl, calls } = fakeConnectorFetch({
      "https://oauth2.googleapis.com/token": {
        status: 200,
        body: { access_token: "ya29.rotated", expires_in: 3600 },
      },
      [driveMetaUrl("file-3")]: {
        status: 200,
        body: { name: "Job posting.txt", mimeType: "text/plain", size: "12" },
      },
      "https://www.googleapis.com/drive/v3/files/file-3?alt=media": {
        status: 200,
        body: "Body text",
      },
    });
    await processOrgImportSource(
      t.db,
      { organizationId, sourceId: source.id },
      deps({ connectorFetchImpl: impl }),
    );
    expect(calls[0]).toBe("https://oauth2.googleapis.com/token");
    expect((await rowNow(source.id)).status).toBe("drafted");
    // The rotation persisted through the choke's FOR UPDATE write.
    expect((await getOrgSourceConnection(t.db, context(), "google_drive"))?.accessToken).toBe(
      "ya29.rotated",
    );
  });

  it("marks the connection invalid on a dead grant and fails non-transiently", async () => {
    await connectDrive({ accessTokenExpiresAt: new Date(Date.now() - 1_000) });
    const source = await seedSource("google_drive_file", "file-4", "Job posting.txt");
    const { impl } = fakeConnectorFetch({
      "https://oauth2.googleapis.com/token": {
        status: 400,
        body: { error: "invalid_grant" },
      },
    });
    await processOrgImportSource(
      t.db,
      { organizationId, sourceId: source.id },
      deps({ connectorFetchImpl: impl }),
    );
    expect(await rowNow(source.id)).toMatchObject({
      status: "failed",
      error: "connector_unauthorized",
    });
    expect(
      (await getOrgSourceConnection(t.db, context(), "google_drive"))?.invalidAt,
    ).not.toBeNull();
  });

  it("retries once with a forced refresh when Drive answers 401, then continues", async () => {
    await connectDrive();
    const source = await seedSource("google_drive_file", "file-7", "Job posting.txt");
    let metaCallCount = 0;
    const { impl } = fakeConnectorFetch({
      "https://oauth2.googleapis.com/token": {
        status: 200,
        body: { access_token: "ya29.forced", expires_in: 3600 },
      },
      [driveMetaUrl("file-7")]: {
        status: 200,
        body: { name: "Job posting.txt", mimeType: "text/plain", size: "12" },
      },
      "https://www.googleapis.com/drive/v3/files/file-7?alt=media": {
        status: 200,
        body: "Body text",
      },
    });
    // The stored (unexpired) token is refused once — revoked upstream.
    const flaky: typeof impl = async (url, init) => {
      if (url === driveMetaUrl("file-7")) {
        metaCallCount += 1;
        if (metaCallCount === 1) {
          return new Response("{}", { status: 401 });
        }
      }
      return await impl(url, init);
    };
    await processOrgImportSource(
      t.db,
      { organizationId, sourceId: source.id },
      deps({ connectorFetchImpl: flaky }),
    );
    expect(metaCallCount).toBe(2);
    expect((await rowNow(source.id)).status).toBe("drafted");
    expect((await getOrgSourceConnection(t.db, context(), "google_drive"))?.accessToken).toBe(
      "ya29.forced",
    );
  });

  it("marks the connection invalid when Drive keeps refusing after the refresh", async () => {
    await connectDrive();
    const source = await seedSource("google_drive_file", "file-8", "Job posting.txt");
    const { impl } = fakeConnectorFetch({
      "https://oauth2.googleapis.com/token": {
        status: 200,
        body: { access_token: "ya29.forced-2", expires_in: 3600 },
      },
      [driveMetaUrl("file-8")]: { status: 401, body: {} },
    });
    await processOrgImportSource(
      t.db,
      { organizationId, sourceId: source.id },
      deps({ connectorFetchImpl: impl }),
    );
    expect(await rowNow(source.id)).toMatchObject({
      status: "failed",
      error: "connector_unauthorized",
    });
    // The card must offer reconnection instead of claiming "connected".
    expect(
      (await getOrgSourceConnection(t.db, context(), "google_drive"))?.invalidAt,
    ).not.toBeNull();
  });

  it("keeps a per-resource 403 from invalidating the whole connection", async () => {
    await connectDrive();
    const source = await seedSource("google_drive_file", "file-10", "Denied.pdf");
    // The refresh mints a token (grant provably alive) yet the resource
    // keeps answering 403 — permissions/export caps, not token death.
    const { impl } = fakeConnectorFetch({
      "https://oauth2.googleapis.com/token": {
        status: 200,
        body: { access_token: "ya29.alive", expires_in: 3600 },
      },
      [driveMetaUrl("file-10")]: { status: 403, body: {} },
    });
    await processOrgImportSource(
      t.db,
      { organizationId, sourceId: source.id },
      deps({ connectorFetchImpl: impl }),
    );
    expect(await rowNow(source.id)).toMatchObject({
      status: "failed",
      error: "connector_unauthorized",
    });
    expect((await getOrgSourceConnection(t.db, context(), "google_drive"))?.invalidAt).toBeNull();
  });

  it("does not mark the connection when the token endpoint itself refuses (client misconfig)", async () => {
    await connectDrive();
    const source = await seedSource("google_drive_file", "file-11", "Job posting.txt");
    const { impl } = fakeConnectorFetch({
      [driveMetaUrl("file-11")]: { status: 401, body: {} },
      "https://oauth2.googleapis.com/token": {
        status: 400,
        body: { error: "invalid_client" },
      },
    });
    await processOrgImportSource(
      t.db,
      { organizationId, sourceId: source.id },
      deps({ connectorFetchImpl: impl }),
    );
    expect(await rowNow(source.id)).toMatchObject({
      status: "failed",
      error: "connector_unauthorized",
    });
    expect((await getOrgSourceConnection(t.db, context(), "google_drive"))?.invalidAt).toBeNull();
  });

  it("retries a provider 5xx (transient) and converts on the last attempt", async () => {
    await connectDrive();
    const source = await seedSource("google_drive_file", "file-5", "Job posting.txt");
    const { impl } = fakeConnectorFetch({
      [driveMetaUrl("file-5")]: { status: 503, body: {} },
    });
    await expect(
      processOrgImportSource(
        t.db,
        { organizationId, sourceId: source.id },
        deps({ connectorFetchImpl: impl }),
      ),
    ).rejects.toThrow();
    expect((await rowNow(source.id)).status).toBe("processing");

    await processOrgImportSource(
      t.db,
      { organizationId, sourceId: source.id },
      deps({ attempt: PROCESS_ORG_IMPORT_SOURCE_MAX_ATTEMPTS, connectorFetchImpl: impl }),
    );
    expect(await rowNow(source.id)).toMatchObject({ status: "failed", error: "fetch_failed" });
  });

  it("names a connector fetch that threw by the provider and a closed word", async () => {
    await connectDrive();
    const source = await seedSource("google_drive_file", "file-6", "Job posting.txt");
    const sentence = `fetch failed ${driveMetaUrl("file-6")} SENTMARK-not-a-token`;
    const { impl } = fakeConnectorFetch({
      [driveMetaUrl("file-6")]: new TypeError(sentence, {
        cause: Object.assign(new Error(`connect ECONNRESET ${sentence}`), { code: "ECONNRESET" }),
      }),
    });
    const failure = await processOrgImportSource(
      t.db,
      { organizationId, sourceId: source.id },
      deps({ connectorFetchImpl: impl }),
    ).then(
      () => null,
      (error: unknown) => error,
    );
    expect(failure).toMatchObject({
      code: "fetch_failed",
      transient: true,
      message: "import source: google_drive fetch failed (ECONNRESET)",
    });
  });
});

describe("notion_page rows", () => {
  it("flattens blocks (child_page titles only) and drafts", async () => {
    await connectNotion();
    const source = await seedSource("notion_page", "page-1", "Hiring criteria");
    const { impl } = fakeConnectorFetch({
      "https://api.notion.com/v1/blocks/page-1/children?*": {
        status: 200,
        body: {
          results: [
            { type: "paragraph", paragraph: { rich_text: [{ plain_text: "Hiring background" }] } },
            { type: "child_page", child_page: { title: "Child page" } },
          ],
          has_more: false,
          next_cursor: null,
        },
      },
    });
    let seen = "";
    await processOrgImportSource(
      t.db,
      { organizationId, sourceId: source.id },
      deps({
        connectorFetchImpl: impl,
        extractJobFragment: async (text) => {
          seen = text;
          return jobFragment;
        },
      }),
    );
    expect(seen).toBe("Hiring background\nChild page");
    expect((await rowNow(source.id)).status).toBe("drafted");
  });

  it("maps a 401 to connector_unauthorized and marks the connection (no refresh path)", async () => {
    await connectNotion();
    const source = await seedSource("notion_page", "page-2", "Hiring criteria");
    const { impl } = fakeConnectorFetch({
      "https://api.notion.com/v1/blocks/page-2/children?*": { status: 401, body: {} },
    });
    await processOrgImportSource(
      t.db,
      { organizationId, sourceId: source.id },
      deps({ connectorFetchImpl: impl }),
    );
    expect(await rowNow(source.id)).toMatchObject({
      status: "failed",
      error: "connector_unauthorized",
    });
    expect((await getOrgSourceConnection(t.db, context(), "notion"))?.invalidAt).not.toBeNull();
  });

  it("keeps a per-resource 403 from invalidating the connection (restricted page)", async () => {
    await connectNotion();
    const source = await seedSource("notion_page", "page-5", "Restricted page");
    const { impl } = fakeConnectorFetch({
      "https://api.notion.com/v1/blocks/page-5/children?*": { status: 403, body: {} },
    });
    await processOrgImportSource(
      t.db,
      { organizationId, sourceId: source.id },
      deps({ connectorFetchImpl: impl }),
    );
    expect(await rowNow(source.id)).toMatchObject({
      status: "failed",
      error: "connector_unauthorized",
    });
    expect((await getOrgSourceConnection(t.db, context(), "notion"))?.invalidAt).toBeNull();
  });

  it("slices the flattened text to the extractor ceiling before the model sees it", async () => {
    await connectNotion();
    const source = await seedSource("notion_page", "page-4", "Large page");
    const { impl } = fakeConnectorFetch({
      "https://api.notion.com/v1/blocks/page-4/children?*": {
        status: 200,
        body: {
          results: [
            {
              type: "paragraph",
              paragraph: { rich_text: [{ plain_text: "€".repeat(70_000) }] },
            },
          ],
          has_more: false,
          next_cursor: null,
        },
      },
    });
    let seenLength = 0;
    await processOrgImportSource(
      t.db,
      { organizationId, sourceId: source.id },
      deps({
        connectorFetchImpl: impl,
        extractJobFragment: async (text) => {
          seenLength = text.length;
          return jobFragment;
        },
      }),
    );
    expect(seenLength).toBe(60_000);
    expect((await rowNow(source.id)).status).toBe("drafted");
  });
});

describe("a row processed while the connection is replaced under it", () => {
  const OLD = { accessToken: "fake-old-access", refreshToken: "fake-old-refresh" };
  const NEW = { accessToken: "fake-new-access", refreshToken: "fake-new-refresh" };
  const connect = (
    grant: { accessToken: string; refreshToken: string | null },
    accountLabel: string,
    more: { provider?: "notion"; accessTokenExpiresAt?: Date | null } = {},
  ) =>
    upsertOrgSourceConnection(t.db, context(), {
      provider: "google_drive",
      accessTokenExpiresAt: new Date(Date.now() + 3_600_000),
      ...grant,
      accountLabel,
      ...more,
    });

  /**
   * A provider answering by the credential it is shown; the reconnect
   * finishes while the first `hold` request is still out — the order is
   * pinned, nothing is timed.
   */
  function providerHolding(
    hold: "token" | "content",
    land: () => Promise<unknown>,
    oldRefresh: "answered" | "refused",
  ) {
    const bearers: string[] = [];
    let held = false;
    const answer = (status: number, body: unknown) => {
      const text = typeof body === "string" ? body : JSON.stringify(body);
      return new Response(text, { status });
    };
    const impl: ConnectorFetchFn = async (url, init) => {
      const isToken = url === "https://oauth2.googleapis.com/token";
      if (!held && hold === (isToken ? "token" : "content")) {
        held = true;
        await land();
      }
      if (isToken) {
        return oldRefresh === "refused"
          ? answer(400, { error: "invalid_grant" })
          : answer(200, { access_token: "fake-minted-from-old", expires_in: 3600 });
      }
      const bearer = (init.headers.authorization ?? "").replace("Bearer ", "");
      bearers.push(bearer);
      if (bearer !== NEW.accessToken) return answer(401, {});
      return url.endsWith("?alt=media")
        ? answer(200, "Body text")
        : answer(200, { name: "Job posting.txt", mimeType: "text/plain", size: "12" });
    };
    return { impl, bearers };
  }

  it.each(["answered", "refused"] as const)(
    "a reconnect landing while the old grant's refresh is out (%s) is neither overwritten nor marked, and the row drafts",
    async (oldRefresh) => {
      await connect(OLD, "old@example.com", { accessTokenExpiresAt: new Date(Date.now() - 1_000) });
      const source = await seedSource("google_drive_file", "file-20", "Job posting.txt");
      const provider = providerHolding("token", () => connect(NEW, "new@example.com"), oldRefresh);
      await processOrgImportSource(
        t.db,
        { organizationId, sourceId: source.id },
        deps({ connectorFetchImpl: provider.impl }),
      );
      expect(await getOrgSourceConnection(t.db, context(), "google_drive")).toMatchObject({
        ...NEW,
        accountLabel: "new@example.com",
        invalidAt: null,
      });
      expect((await rowNow(source.id)).status).toBe("drafted");
      expect(new Set(provider.bearers)).toEqual(new Set([NEW.accessToken]));
    },
  );

  it("marks the new connection only on a refusal of its own refreshed token", async () => {
    await connect(OLD, "old@example.com");
    const source = await seedSource("google_drive_file", "file-21", "Job posting.txt");
    // Every bearer but the new connection's stored one is refused, its refreshed one included.
    const provider = providerHolding("content", () => connect(NEW, "new@example.com"), "answered");
    await processOrgImportSource(
      t.db,
      { organizationId, sourceId: source.id },
      deps({ connectorFetchImpl: provider.impl }),
    );
    expect(await rowNow(source.id)).toMatchObject({
      status: "failed",
      error: "connector_unauthorized",
    });
    const marked = await getOrgSourceConnection(t.db, context(), "google_drive");
    expect(marked?.refreshToken).toBe(NEW.refreshToken);
    expect(marked?.invalidAt).not.toBeNull();
  });

  it("a Notion reconnect landing before the old token's 401 is not marked; that row fails unauthorized", async () => {
    const notion = { provider: "notion", accessTokenExpiresAt: null } as const;
    await connect({ accessToken: OLD.accessToken, refreshToken: null }, "old workspace", notion);
    const source = await seedSource("notion_page", "page-20", "Job details");
    const provider = providerHolding(
      "content",
      () =>
        connect({ accessToken: "fake-notion-new", refreshToken: null }, "new workspace", notion),
      "answered",
    );
    await processOrgImportSource(
      t.db,
      { organizationId, sourceId: source.id },
      deps({ connectorFetchImpl: provider.impl }),
    );
    expect(await rowNow(source.id)).toMatchObject({
      status: "failed",
      error: "connector_unauthorized",
    });
    expect(await getOrgSourceConnection(t.db, context(), "notion")).toMatchObject({
      accessToken: "fake-notion-new",
      invalidAt: null,
    });
  });
});

describe("connection preconditions", () => {
  it("fails non-transiently without a connection, and with an invalid one — no provider call", async () => {
    const missing = await seedSource("notion_page", "page-3", "Hiring criteria");
    const idle = fakeConnectorFetch({});
    await processOrgImportSource(
      t.db,
      { organizationId, sourceId: missing.id },
      deps({ connectorFetchImpl: idle.impl }),
    );
    expect(await rowNow(missing.id)).toMatchObject({
      status: "failed",
      error: "connector_unauthorized",
    });

    const connected = await connectDrive();
    await markOrgSourceConnectionInvalid(t.db, context(), "google_drive", connected);
    const invalid = await seedSource("google_drive_file", "file-6", "Job posting.txt");
    await processOrgImportSource(
      t.db,
      { organizationId, sourceId: invalid.id },
      deps({ connectorFetchImpl: idle.impl }),
    );
    expect(await rowNow(invalid.id)).toMatchObject({
      status: "failed",
      error: "connector_unauthorized",
    });
    expect(idle.calls).toEqual([]);
  });
});

describe("the four-quadrant preview", () => {
  it("carries a drafted connector row through the unchanged fold with its pick label", async () => {
    await connectNotion();
    const source = await seedSource("notion_page", "page-9", "Hiring criteria note");
    const { impl } = fakeConnectorFetch({
      "https://api.notion.com/v1/blocks/page-9/children?*": {
        status: 200,
        body: {
          results: [{ type: "paragraph", paragraph: { rich_text: [{ plain_text: "Body" }] } }],
          has_more: false,
          next_cursor: null,
        },
      },
    });
    await processOrgImportSource(
      t.db,
      { organizationId, sourceId: source.id },
      deps({ connectorFetchImpl: impl }),
    );
    const row = await rowNow(source.id);
    const review = computeJobImportReview(
      {
        posting: { description: "", skillsRequired: [], skillsPreferred: [] },
        brief: null,
      },
      [
        {
          sourceId: row.id,
          label: row.label,
          fragment: jobImportFragmentSchema.parse(row.draft?.fragment),
          resolved: row.draft?.resolved,
        },
      ],
    );
    const attributions = [
      ...review.publicFacts.map((entry) => entry.sourceLabel),
      ...review.briefMaterials.map((entry) => entry.sourceLabel),
      ...review.openQuestions.map((entry) => entry.sourceLabel),
    ];
    expect(attributions.length).toBeGreaterThan(0);
    expect(new Set(attributions)).toEqual(new Set(["Hiring criteria note"]));
  });
});

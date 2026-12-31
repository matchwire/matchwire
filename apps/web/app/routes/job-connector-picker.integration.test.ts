import { randomUUID } from "node:crypto";
import type { ConnectorFetchFn } from "@matchwire/connectors";
import {
  closeDb,
  createStaffInvitation,
  deleteOrgSourceConnection,
  getDb,
  getOrgSourceConnection,
  jobs,
  listOrgImportSources,
  markOrgSourceConnectionInvalid,
  organizations,
  persons,
  upsertOrgSourceConnection,
} from "@matchwire/db";
import { createTestDb, first, type TestDb, truncateAll } from "@matchwire/db/testing";
import { JOB_POSTING_VERSION, type JobPosting, CANDIDATE_PROFILE_VERSION } from "@matchwire/schema";
import { sql } from "drizzle-orm";
import { RouterContextProvider } from "react-router";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { acceptInvitation, signInStaff } from "../auth/staff-actions.server";
import { connectorSearchFailure, searchConnectorSources } from "../company-import.server";
import { i18nextMiddleware } from "../i18n/i18next.server";
import { action as briefAction } from "./job-brief";
import { action as newAction } from "./job-new";

/**
 * The connector picker end to end against a real database (ADR-0148, fake
 * fetch — no provider is ever dialed): search requires a live connection and
 * persists nothing, registration re-validates the connection server-side and
 * writes the new kind rows with their same-transaction enqueue, an invalid
 * pick fails the whole batch, and `/jobs/new` never leaves a placeholder
 * posting behind a refused submission.
 */

let t: TestDb;
let previousUrl: string | undefined;
let organizationId: string;
let jobId: string;
let inviterId: string;

const posting = {
  schemaVersion: JOB_POSTING_VERSION,
  title: "Accounting staff",
  description: "Monthly close",
  hiringOrganization: { name: "Hiring Company" },
} as JobPosting;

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
  await t.db.execute(sql`DELETE FROM graphile_worker._private_jobs`);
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
        resume: { schemaVersion: CANDIDATE_PROFILE_VERSION, basics: { name: "Inviter" } },
      })
      .returning(),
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

function cookieOf(headers: Headers): string {
  return headers
    .getSetCookie()
    .map((line) => line.split(";")[0])
    .join("; ");
}

async function staffSession(): Promise<string> {
  const email = `staff-${randomUUID()}@example.com`;
  const password = "staff password 123";
  const created = await createStaffInvitation(
    getDb(),
    { organizationId },
    { email, role: "admin", invitedByPersonId: inviterId },
  );
  await acceptInvitation(new Request("http://localhost/org/invite"), {
    token: created.token,
    name: "Staff Member",
    password,
  });
  const signedIn = await signInStaff(new Request("http://localhost/org/signin"), {
    email,
    password,
  });
  if (!signedIn.ok) throw new Error("staff sign-in failed");
  return cookieOf(signedIn.headers);
}

async function runBriefAction(cookie: string, form: FormData): Promise<unknown> {
  const request = new Request(`http://localhost/jobs/${jobId}/brief`, {
    method: "POST",
    body: form,
    headers: { cookie },
  });
  const context = new RouterContextProvider();
  const params = { jobId };
  let result: unknown;
  await i18nextMiddleware({ request, context, params } as never, async () => {
    result = await briefAction({ request, context, params } as unknown as Parameters<
      typeof briefAction
    >[0]);
    return new Response(null);
  });
  return result;
}

async function runNewAction(cookie: string, form: FormData): Promise<unknown> {
  const request = new Request("http://localhost/jobs/new", {
    method: "POST",
    body: form,
    headers: { cookie },
  });
  const context = new RouterContextProvider();
  let result: unknown;
  await i18nextMiddleware({ request, context, params: {} } as never, async () => {
    result = await newAction({ request, context, params: {} } as unknown as Parameters<
      typeof newAction
    >[0]);
    return new Response(null);
  });
  return result;
}

const statusOf = (result: unknown): number | undefined =>
  (result as { init?: { status?: number } }).init?.status;

const context = () => ({ organizationId });

const connectDrive = () =>
  upsertOrgSourceConnection(getDb(), context(), {
    provider: "google_drive",
    accessToken: "ya29.live",
    refreshToken: "1//r",
    accessTokenExpiresAt: new Date(Date.now() + 3_600_000),
    accountLabel: "recruiting@example.com",
  });

async function connectorJobs(): Promise<Array<{ payload: Record<string, unknown> }>> {
  const result = await t.db.execute(
    sql`SELECT p.payload FROM graphile_worker.jobs j
        JOIN graphile_worker._private_jobs p ON p.id = j.id
        WHERE j.task_identifier = 'org_import:process_source' ORDER BY p.id`,
  );
  return result.rows as Array<{ payload: Record<string, unknown> }>;
}

function isKeyForUrl(candidate: string, url: string) {
  return candidate.endsWith("*") ? url.startsWith(candidate.slice(0, -1)) : url === candidate;
}

function fakeFetch(script: Record<string, { status: number; body: unknown }>): {
  impl: ConnectorFetchFn;
  calls: string[];
} {
  const calls: string[] = [];
  const impl: ConnectorFetchFn = async (url) => {
    calls.push(url);
    const key = Object.keys(script).find((candidate) => isKeyForUrl(candidate, url));
    const scripted = key === undefined ? undefined : script[key];
    if (scripted === undefined) throw new Error(`unscripted fetch: ${url}`);
    const text = typeof scripted.body === "string" ? scripted.body : JSON.stringify(scripted.body);
    return {
      status: scripted.status,
      headers: { get: () => null },
      text: async () => text,
      arrayBuffer: async () => new ArrayBuffer(0),
    };
  };
  return { impl, calls };
}

const pickField = (pick: { provider: string; ref: string; label: string }) => JSON.stringify(pick);

describe("connector-search", () => {
  it("refuses without a connection and answers 409 through the route", async () => {
    const cookie = await staffSession();
    const form = new FormData();
    form.set("_action", "connector-search");
    form.set("provider", "google_drive");
    form.set("query", "Jobs");
    expect(statusOf(await runBriefAction(cookie, form))).toBe(409);
  });

  it("maps provider hits to {ref,label} and persists nothing", async () => {
    await connectDrive();
    const { impl, calls } = fakeFetch({
      "https://www.googleapis.com/drive/v3/files?*": {
        status: 200,
        body: { files: [{ id: "file-1", name: "Job posting.docx" }] },
      },
    });
    const result = await searchConnectorSources(
      context(),
      inviterId,
      { provider: "google_drive", query: "Jobs" },
      { fetchImpl: impl },
    );
    expect(result).toEqual({ ok: true, results: [{ ref: "file-1", label: "Job posting.docx" }] });
    expect(calls).toHaveLength(1);
    // A type-ahead never grows rows.
    expect(await listOrgImportSources(getDb(), context(), { jobId })).toHaveLength(0);
  });

  it("reports an invalid connection as not connected, and a dead grant as unauthorized", async () => {
    const connected = await connectDrive();
    await markOrgSourceConnectionInvalid(getDb(), context(), "google_drive", connected);
    const idle = fakeFetch({});
    expect(
      await searchConnectorSources(
        context(),
        inviterId,
        { provider: "google_drive", query: "x" },
        { fetchImpl: idle.impl },
      ),
    ).toEqual({ ok: false, error: "not_connected" });
    expect(idle.calls).toEqual([]);

    // A live row whose refresh dies: the search reports unauthorized and the row is marked.
    await upsertOrgSourceConnection(getDb(), context(), {
      provider: "google_drive",
      accessToken: "ya29.stale",
      refreshToken: "1//dead",
      accessTokenExpiresAt: new Date(Date.now() - 1_000),
      accountLabel: "recruiting@example.com",
    });
    const dead = fakeFetch({
      "https://oauth2.googleapis.com/token": { status: 400, body: { error: "invalid_grant" } },
    });
    expect(
      await searchConnectorSources(
        context(),
        inviterId,
        { provider: "google_drive", query: "x" },
        { fetchImpl: dead.impl },
      ),
    ).toEqual({ ok: false, error: "unauthorized" });
  });

  it("enforces the search budget through the injected limiter and maps it to 429", async () => {
    await connectDrive();
    const idle = fakeFetch({});
    const exceeded = await searchConnectorSources(
      context(),
      inviterId,
      { provider: "google_drive", query: "x" },
      { fetchImpl: idle.impl, rateLimiter: { limit: async () => ({ success: false }) } },
    );
    expect(exceeded).toEqual({ ok: false, error: "rate_limited" });
    expect(idle.calls).toEqual([]);
    const failure = connectorSearchFailure(
      ((key: string) => key) as unknown as Parameters<typeof connectorSearchFailure>[0],
      exceeded as Extract<Awaited<ReturnType<typeof searchConnectorSources>>, { ok: false }>,
    );
    expect(failure.status).toBe(429);

    // A broken limiter fails OPEN — Redis down must not take the picker down.
    const { impl, calls } = fakeFetch({
      "https://www.googleapis.com/drive/v3/files?*": { status: 200, body: { files: [] } },
    });
    const open = await searchConnectorSources(
      context(),
      inviterId,
      { provider: "google_drive", query: "x" },
      {
        fetchImpl: impl,
        rateLimiter: {
          limit: async () => {
            throw new Error("redis down");
          },
        },
      },
    );
    expect(open).toEqual({ ok: true, results: [] });
    expect(calls).toHaveLength(1);
  });

  it("retries a 401 once with a forced refresh, and marks the connection on a terminal refusal", async () => {
    await connectDrive();
    // First files call answers 401; the forced refresh rotates the token; the retry succeeds.
    let filesCallCount = 0;
    const { impl } = fakeFetch({
      "https://oauth2.googleapis.com/token": {
        status: 200,
        body: { access_token: "ya29.rotated", expires_in: 3600 },
      },
      "https://www.googleapis.com/drive/v3/files?*": { status: 200, body: { files: [] } },
    });
    const flaky: typeof impl = async (url, init) => {
      if (url.startsWith("https://www.googleapis.com/drive/v3/files?")) {
        filesCallCount += 1;
        if (filesCallCount === 1) {
          return {
            status: 401,
            headers: { get: () => null },
            text: async () => "{}",
            arrayBuffer: async () => new ArrayBuffer(0),
          };
        }
      }
      return await impl(url, init);
    };
    expect(
      await searchConnectorSources(
        context(),
        inviterId,
        { provider: "google_drive", query: "x" },
        { fetchImpl: flaky },
      ),
    ).toEqual({ ok: true, results: [] });
    expect(filesCallCount).toBe(2);
    expect((await getOrgSourceConnection(getDb(), context(), "google_drive"))?.accessToken).toBe(
      "ya29.rotated",
    );

    // The provider keeps answering 401 even after the refresh: terminal
    // unauthorized AND the row is marked so the UI offers reconnection.
    const refusing = fakeFetch({
      "https://oauth2.googleapis.com/token": {
        status: 200,
        body: { access_token: "ya29.rotated-2", expires_in: 3600 },
      },
      "https://www.googleapis.com/drive/v3/files?*": { status: 401, body: {} },
    });
    expect(
      await searchConnectorSources(
        context(),
        inviterId,
        { provider: "google_drive", query: "x" },
        { fetchImpl: refusing.impl },
      ),
    ).toEqual({ ok: false, error: "unauthorized" });
    expect(
      (await getOrgSourceConnection(getDb(), context(), "google_drive"))?.invalidAt,
    ).not.toBeNull();
  });

  it("answers a token endpoint that fails the forced refresh as unauthorized, and leaves the connection unmarked", async () => {
    await connectDrive();
    const outage = fakeFetch({
      "https://oauth2.googleapis.com/token": { status: 503, body: {} },
      "https://www.googleapis.com/drive/v3/files?*": { status: 401, body: {} },
    });
    expect(
      await searchConnectorSources(
        context(),
        inviterId,
        { provider: "google_drive", query: "x" },
        { fetchImpl: outage.impl },
      ),
    ).toEqual({ ok: false, error: "unauthorized" });
    expect(
      (await getOrgSourceConnection(getDb(), context(), "google_drive"))?.invalidAt,
    ).toBeNull();
  });

  it("keeps a per-resource 403 from invalidating the whole connection", async () => {
    await connectDrive();
    // The grant is provably alive (the refresh mints a token), yet the
    // resource answers 403 — permissions/quota, not token death.
    const perResource = fakeFetch({
      "https://oauth2.googleapis.com/token": {
        status: 200,
        body: { access_token: "ya29.alive", expires_in: 3600 },
      },
      "https://www.googleapis.com/drive/v3/files?*": { status: 403, body: {} },
    });
    expect(
      await searchConnectorSources(
        context(),
        inviterId,
        { provider: "google_drive", query: "x" },
        { fetchImpl: perResource.impl },
      ),
    ).toEqual({ ok: false, error: "unauthorized" });
    expect(
      (await getOrgSourceConnection(getDb(), context(), "google_drive"))?.invalidAt,
    ).toBeNull();
  });

  it("refuses a garbled search submission with 400", async () => {
    const cookie = await staffSession();
    const form = new FormData();
    form.set("_action", "connector-search");
    form.set("provider", "dropbox");
    form.set("query", "x");
    expect(statusOf(await runBriefAction(cookie, form))).toBe(400);
  });
});

describe("connector-search while the connection is replaced under it", () => {
  const OLD = { accessToken: "fake-old-access", refreshToken: "fake-old-refresh" };
  const NEW = { accessToken: "fake-new-access", refreshToken: "fake-new-refresh" };
  const MINTED_FROM_OLD = "fake-minted-from-old";
  const MINTED_FROM_NEW = "fake-minted-from-new";
  const expired = new Date(Date.now() - 1_000);
  const alive = new Date(Date.now() + 3_600_000);

  const connect = (
    grant: { accessToken: string; refreshToken: string | null },
    accountLabel: string,
    more: { provider?: "google_drive" | "notion"; accessTokenExpiresAt?: Date | null } = {},
  ) =>
    upsertOrgSourceConnection(getDb(), context(), {
      provider: "google_drive",
      accessTokenExpiresAt: alive,
      ...grant,
      accountLabel,
      ...more,
    });

  /**
   * A provider that answers by the credential it is shown, and lets `land`
   * (a reconnect or a disconnect) finish while its first `hold` request is
   * still out — the order is pinned, nothing is timed.
   */
  function providerHolding(
    hold: "token" | "search",
    land: () => Promise<unknown>,
    behaviour: { oldRefresh?: "refused"; refusedBearers?: string[] } = {},
  ) {
    const bearers: string[] = [];
    let held = false;
    const answer = (status: number, body: unknown) => ({
      status,
      headers: { get: () => null },
      text: async () => JSON.stringify(body),
      arrayBuffer: async () => new ArrayBuffer(0),
    });
    const impl: ConnectorFetchFn = async (url, init) => {
      const isToken = url === "https://oauth2.googleapis.com/token";
      if (!held && hold === (isToken ? "token" : "search")) {
        held = true;
        await land();
      }
      if (isToken) {
        const fromOld = new URLSearchParams(init.body).get("refresh_token") === OLD.refreshToken;
        if (fromOld && behaviour.oldRefresh === "refused") {
          return answer(400, { error: "invalid_grant" });
        }
        const minted = fromOld ? MINTED_FROM_OLD : MINTED_FROM_NEW;
        return answer(200, { access_token: minted, expires_in: 3600 });
      }
      const bearer = (init.headers.authorization ?? "").replace("Bearer ", "");
      bearers.push(bearer);
      return behaviour.refusedBearers?.includes(bearer) === true
        ? answer(401, {})
        : answer(200, { files: [], results: [] });
    };
    return { impl, bearers };
  }

  const search = (impl: ConnectorFetchFn, provider: "google_drive" | "notion" = "google_drive") =>
    searchConnectorSources(context(), inviterId, { provider, query: "x" }, { fetchImpl: impl });
  const row = (provider: "google_drive" | "notion" = "google_drive") =>
    getOrgSourceConnection(getDb(), context(), provider);

  it.each([
    { oldRefresh: undefined, name: "its refresh is answered" },
    { oldRefresh: "refused" as const, name: "its refresh is refused" },
  ])(
    "a reconnect landing before $name leaves the row the new connection's, and the search runs on it",
    async ({ oldRefresh }) => {
      await connect(OLD, "old@example.com", { accessTokenExpiresAt: expired });
      const provider = providerHolding("token", () => connect(NEW, "new@example.com"), {
        oldRefresh,
      });
      const result = await search(provider.impl);
      expect(await row()).toMatchObject({
        ...NEW,
        accountLabel: "new@example.com",
        invalidAt: null,
      });
      expect(result).toEqual({ ok: true, results: [] });
      expect(provider.bearers).toEqual([NEW.accessToken]);
    },
  );

  it("a Notion reconnect landing before the old token's 401 is not marked; that one search is unauthorized", async () => {
    const notion = { provider: "notion", accessTokenExpiresAt: null } as const;
    await connect({ accessToken: OLD.accessToken, refreshToken: null }, "old workspace", notion);
    const provider = providerHolding(
      "search",
      () => connect({ accessToken: NEW.accessToken, refreshToken: null }, "new workspace", notion),
      { refusedBearers: [OLD.accessToken] },
    );
    expect(await search(provider.impl, "notion")).toEqual({ ok: false, error: "unauthorized" });
    expect(await row("notion")).toMatchObject({ accessToken: NEW.accessToken, invalidAt: null });
  });

  it("marks the new connection only on a refusal of its own refreshed token", async () => {
    await connect(OLD, "old@example.com");
    const provider = providerHolding("search", () => connect(NEW, "new@example.com"), {
      refusedBearers: [OLD.accessToken, MINTED_FROM_NEW],
    });
    expect(await search(provider.impl)).toEqual({ ok: false, error: "unauthorized" });
    expect(provider.bearers).toEqual([OLD.accessToken, MINTED_FROM_NEW]);
    const marked = await row();
    expect(marked?.refreshToken).toBe(NEW.refreshToken);
    expect(marked?.invalidAt).not.toBeNull();
  });

  it("a disconnect landing during the refresh answers as no connection; the minted token is never used", async () => {
    await connect(OLD, "old@example.com", { accessTokenExpiresAt: expired });
    const provider = providerHolding("token", () =>
      deleteOrgSourceConnection(getDb(), context(), "google_drive"),
    );
    expect(await search(provider.impl)).toEqual({ ok: false, error: "not_connected" });
    expect(provider.bearers).toEqual([]);
    expect(await row()).toBeNull();
  });
});

describe("register-imports with connector picks", () => {
  it("registers the new kind rows with their same-tx enqueue", async () => {
    await connectDrive();
    const cookie = await staffSession();
    const form = new FormData();
    form.set("_action", "register-imports");
    form.append(
      "connector",
      pickField({ provider: "google_drive", ref: "file-1", label: "Job posting.docx" }),
    );
    form.append(
      "connector",
      pickField({ provider: "google_drive", ref: "file-2", label: "Interview notes" }),
    );
    expect(await runBriefAction(cookie, form)).toMatchObject({ ok: true, registered: 2 });
    const rows = await listOrgImportSources(getDb(), context(), { jobId });
    expect(rows.map((row) => [row.kind, row.ref, row.label, row.content])).toEqual([
      ["google_drive_file", "file-1", "Job posting.docx", null],
      ["google_drive_file", "file-2", "Interview notes", null],
    ]);
    expect(await connectorJobs()).toHaveLength(2);
  });

  it("fails the whole batch when any pick's provider is not connected", async () => {
    await connectDrive();
    const cookie = await staffSession();
    const form = new FormData();
    form.set("_action", "register-imports");
    form.append("url", "https://example.com/jd");
    form.append(
      "connector",
      pickField({ provider: "google_drive", ref: "file-1", label: "Job posting.docx" }),
    );
    // Notion is configured but never connected — the server is the true gate.
    form.append(
      "connector",
      pickField({ provider: "notion", ref: "page-1", label: "Hiring criteria" }),
    );
    expect(statusOf(await runBriefAction(cookie, form))).toBe(400);
    expect(await listOrgImportSources(getDb(), context(), { jobId })).toHaveLength(0);
    expect(await connectorJobs()).toHaveLength(0);
  });

  it("refuses a forged pick (garbled JSON / empty ref) before any write", async () => {
    await connectDrive();
    const cookie = await staffSession();
    for (const value of [
      "not-json",
      pickField({ provider: "google_drive", ref: "", label: "Empty reference" }),
      JSON.stringify({ provider: "google_drive", ref: "file-1" }),
    ]) {
      const form = new FormData();
      form.set("_action", "register-imports");
      form.append("connector", value);
      expect(statusOf(await runBriefAction(cookie, form))).toBe(400);
    }
    expect(await listOrgImportSources(getDb(), context(), { jobId })).toHaveLength(0);
  });

  it("shares the 10-source ceiling with the other lanes", async () => {
    await connectDrive();
    const cookie = await staffSession();
    const form = new FormData();
    form.set("_action", "register-imports");
    for (let index = 0; index < 6; index += 1) {
      form.append("url", `https://example.com/jd-${String(index)}`);
    }
    for (let index = 0; index < 5; index += 1) {
      form.append(
        "connector",
        pickField({ provider: "google_drive", ref: `file-${String(index)}`, label: "Job posting" }),
      );
    }
    expect(statusOf(await runBriefAction(cookie, form))).toBe(400);
    expect(await listOrgImportSources(getDb(), context(), { jobId })).toHaveLength(0);
  });
});

describe("/jobs/new with connector picks", () => {
  const jobCount = async () => (await t.db.select().from(jobs)).length;

  it("creates the placeholder draft only for a submission that registers", async () => {
    await connectDrive();
    const cookie = await staffSession();
    const before = await jobCount();

    // A pick for an unconnected provider refuses — and leaves no orphan draft.
    const refused = new FormData();
    refused.set("_action", "register-imports");
    refused.append(
      "connector",
      pickField({ provider: "notion", ref: "page-1", label: "Hiring criteria" }),
    );
    expect(statusOf(await runNewAction(cookie, refused))).toBe(400);
    expect(await jobCount()).toBe(before);

    const accepted = new FormData();
    accepted.set("_action", "register-imports");
    accepted.append(
      "connector",
      pickField({ provider: "google_drive", ref: "file-9", label: "Job posting.docx" }),
    );
    const result = await runNewAction(cookie, accepted);
    expect(result).toBeInstanceOf(Response);
    expect((result as Response).headers.get("location")).toMatch(/^\/jobs\/[0-9a-f-]+\/brief$/);
    expect(await jobCount()).toBe(before + 1);
  });
});

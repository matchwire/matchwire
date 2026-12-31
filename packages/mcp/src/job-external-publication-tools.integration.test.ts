import { randomUUID } from "node:crypto";
import {
  changeOrgMemberRole,
  jobExternalPublicationChanges,
  jobExternalPublications,
  jobs,
  jobVersions,
  orgMemberships,
  organizations,
  persons,
  staffAuthOauthAccessTokens,
  staffAuthOauthClients,
  staffAuthUsers,
  hashOAuthToken,
} from "@matchwire/db";
import { createTestDb, first, type TestDb, truncateAll } from "@matchwire/db/testing";
import {
  type BearerKeyResolution,
  bearerKeyExtensionSlot,
  editionMetadataSlot,
} from "@matchwire/edition";
import { loadInlineEdition, oneBearerKeyExtension } from "@matchwire/edition/testing";
import {
  JOB_POSTING_VERSION,
  type JobPosting,
  publicJobPath,
  CANDIDATE_PROFILE_VERSION,
} from "@matchwire/schema";
import type { Client } from "@modelcontextprotocol/client";
import { asc, eq, sql } from "drizzle-orm";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { resolveViewerContext, toolCredentialOf } from "./auth";
import {
  getJobExternalPublicationTool,
  grantJobExternalPublicationTool,
  withdrawJobExternalPublicationTool,
} from "./job-external-publication-tools";
import { updateJobPostingTool } from "./job-posting-tools";
import { connectTools, type ToolCallResult } from "./testing/confidential-job-world";
import type { ToolContext } from "./tool";
import { toolErrorEnvelopeSchema, toolErrorEnvelopeOf } from "./tool-error";

/**
 * Real-database coverage (ADR-0056) of the three internet-listing tools over
 * the external-publication choke points (ADR-0082): the api-key and staff
 * OAuth arms of the reference, the attribution rows they leave, the two CAS
 * axes, the stable not_found over invisible jobs and unbound keys, the
 * authority refusal after a revoked key or an expired token, and readiness
 * as a read-time judgement. That readiness never blocks a grant is the
 * seam's, held by `packages/db`'s external-publication tests.
 */

const PUBLIC_WEB_URL = "https://app.matchwire.example";

const ALL_TOOLS = [
  getJobExternalPublicationTool,
  grantJobExternalPublicationTool,
  withdrawJobExternalPublicationTool,
  // The address is entered through the posting writer; the read
  // here must see the readiness flip without any second seam.
  updateJobPostingTool,
];

const RESUME = { schemaVersion: CANDIDATE_PROFILE_VERSION, basics: { name: "Staff Person" } };

/** Market-publishable AND externally ready: address, contact, JP location and the statutory items. */
const READY_POSTING: JobPosting = {
  schemaVersion: JOB_POSTING_VERSION,
  title: "Founding Engineer",
  description: "Help build the AI-native talent marketplace.",
  hiringOrganization: {
    name: "matchwire",
    address: "10F Marunouchi Building, 1-1-1 Marunouchi, Chiyoda, Tokyo",
  },
  contact: { email: "careers@matchwire.example" },
  jobLocations: ["JP-13"],
  baseSalary: { currency: "JPY", min: 8_000_000, max: 14_000_000, unit: "YEAR" },
  laborConditions: {
    placeOfWork: "Head office, 1-1-1 Marunouchi, Chiyoda, Tokyo",
    placeOfWorkChangeScope: "Company-designated offices",
    workScopeChange: "Duties assigned by the company",
    contractPeriod: { type: "indefinite" },
    probation: { exists: true, detail: "Three months with unchanged terms" },
    workingHours: { start: "09:00", end: "18:00", breakMinutes: 60, overtime: true },
    socialInsurance: ["health_insurance", "employees_pension"],
    smokingPolicy: { measures: "no_smoking_indoors" },
  },
};

/** The same posting without the address — market-publishable, externally short. */
const ADDRESSLESS_POSTING: JobPosting = {
  ...READY_POSTING,
  hiringOrganization: { name: "matchwire" },
};

let t: TestDb;
let org: string;
let otherOrg: string;
let staffPersonId: string;
let staffUserId: string;
let apiCredentialId: string;
let apiSecret: string;
let staffSubjectToken: string;

// Authentication and publication consult the same key store so the write sees a
// revocation even after the connection has authenticated. The check requires a live
// posting:write key for the organization, unbound or bound to the same person.
const issuedKeys = new Map<string, BearerKeyResolution & { revoked: boolean }>();
function issueKey(key: Omit<BearerKeyResolution, "credentialId">): {
  readonly id: string;
  readonly secret: string;
} {
  const id = randomUUID();
  const secret = `key-${randomUUID()}`;
  issuedKeys.set(secret, { ...key, credentialId: id, revoked: false });
  return { id, secret };
}
function revokeKey(secret: string): void {
  const key = issuedKeys.get(secret);
  if (key !== undefined) issuedKeys.set(secret, { ...key, revoked: true });
}
const liveKeys = () => [...issuedKeys.values()].filter((key) => !key.revoked);
let oauthToken: string;
let oauthTokenId: string;
let oauthClientId: string;
let publishedJob: string;
let draftJob: string;
let confidentialJob: string;
let foreignJob: string;
let addresslessJob: string;
let validThrough: string;

beforeAll(async () => {
  t = await createTestDb();
  await loadInlineEdition((registry) => {
    registry.register(editionMetadataSlot, { name: "test-ee", version: "0.0.0" });
    registry.register(
      bearerKeyExtensionSlot,
      oneBearerKeyExtension(
        ({ secret }) => {
          const key = issuedKeys.get(secret);
          if (key === undefined || key.revoked) return null;
          const { revoked: _revoked, ...resolution } = key;
          return resolution;
        },
        ({ credentialId, organizationId, personId, subjectToken }) => {
          const key = liveKeys().find((candidate) => candidate.credentialId === credentialId);
          const writes =
            key !== undefined &&
            (key.scopes.includes("posting:write") || key.scopes.join() === "*");
          return key === undefined ||
            key.organizationId !== organizationId ||
            !writes ||
            (key.personId !== null &&
              (key.personId !== personId || key.subjectToken !== subjectToken))
            ? null
            : { viewerPersonId: key.personId };
        },
      ),
    );
  });
});

afterAll(async () => {
  await t.drop();
});

async function insertJob(
  organizationId: string,
  posting: JobPosting,
  options: { published: boolean; assigneeOnly?: boolean },
): Promise<string> {
  const job = first(
    await t.db
      .insert(jobs)
      .values({
        organizationId,
        title: posting.title,
        posting,
        publishedAt: options.published ? new Date() : null,
        assigneeOnly: options.assigneeOnly ?? false,
      })
      .returning(),
  );
  await t.db.insert(jobVersions).values({ organizationId, jobId: job.id, version: 1, posting });
  return job.id;
}

beforeEach(async () => {
  await truncateAll(t.db);
  org = first(
    await t.db.insert(organizations).values({ name: "listing organization" }).returning(),
  ).id;
  otherOrg = first(await t.db.insert(organizations).values({ name: "other" }).returning()).id;
  issuedKeys.clear();
  const staff = first(
    await t.db
      .insert(persons)
      .values({ name: "Staff Person", email: `staff-${randomUUID()}@example.com`, resume: RESUME })
      .returning(),
  );
  staffPersonId = staff.id;
  staffSubjectToken = staff.subjectToken;
  await t.db
    .insert(orgMemberships)
    .values({ organizationId: org, personId: staffPersonId, role: "member" });
  staffUserId = first(
    await t.db
      .insert(staffAuthUsers)
      .values({
        personId: staffPersonId,
        organizationId: org,
        name: "Staff Person",
        email: `staff-user-${randomUUID()}@example.com`,
      })
      .returning(),
  ).id;
  const client = first(
    await t.db
      .insert(staffAuthOauthClients)
      .values({
        name: "Example Org MCP Client",
        clientId: `org-client-${randomUUID()}`,
        redirectUris: ["https://client.example/callback"],
      })
      .returning(),
  );
  oauthClientId = client.clientId;
  oauthToken = `staff-at-${randomUUID()}`;
  oauthTokenId = first(
    await t.db
      .insert(staffAuthOauthAccessTokens)
      .values({
        token: hashOAuthToken(oauthToken),
        expiresAt: new Date(Date.now() + 60_000),
        clientId: client.clientId,
        userId: staffUserId,
        scopes: ["openid", "posting:read", "posting:write"],
      })
      .returning(),
  ).id;
  const bound = issueKey({
    organizationId: org,
    personId: staffPersonId,
    subjectToken: staffSubjectToken,
    scopes: ["posting:read", "posting:write"],
  });
  apiCredentialId = bound.id;
  apiSecret = bound.secret;

  publishedJob = await insertJob(org, READY_POSTING, { published: true });
  draftJob = await insertJob(org, READY_POSTING, { published: false });
  confidentialJob = await insertJob(org, READY_POSTING, { published: true, assigneeOnly: true });
  foreignJob = await insertJob(otherOrg, READY_POSTING, { published: true });
  addresslessJob = await insertJob(org, ADDRESSLESS_POSTING, { published: true });
  validThrough = first(
    (
      await t.db.execute(
        sql`SELECT to_char((clock_timestamp() + interval '1 year') AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"') AS at`,
      )
    ).rows as { at: string }[],
  ).at;
});

/** A context resolved the way the transport resolves it — through the real three-store seam. */
async function resolvedContext(secret: string): Promise<ToolContext> {
  const resolved = await resolveViewerContext(t.db, secret, "employer");
  if (resolved === null) throw new Error("the fixture credential did not resolve");
  return {
    db: t.db,
    viewer: resolved.viewer,
    credential: toolCredentialOf(resolved),
    publicWebUrl: PUBLIC_WEB_URL,
  };
}

async function connectedClient(ctx: ToolContext) {
  return await connectTools(ALL_TOOLS, ctx);
}

async function call(
  client: Client,
  name: string,
  args: Record<string, unknown>,
): Promise<ToolCallResult> {
  return (await client.callTool({ name, arguments: args })) as ToolCallResult;
}

function errorOf(result: ToolCallResult) {
  expect(result.isError).toBe(true);
  return toolErrorEnvelopeSchema.parse(toolErrorEnvelopeOf(result)).error;
}

const NOT_FOUND = { code: "not_found" };

function grantArgs(jobId: string, patch: Record<string, unknown> = {}) {
  return {
    jobId,
    expectedPermissionVersion: 0,
    expectedPostingVersion: 1,
    originalPublishedAt: "2026-09-01T00:00:00+09:00",
    validThrough,
    ...patch,
  };
}

async function history() {
  return t.db
    .select({
      jobId: jobExternalPublicationChanges.jobId,
      version: jobExternalPublicationChanges.version,
      operation: jobExternalPublicationChanges.operation,
      actorKind: jobExternalPublicationChanges.actorKind,
      credentialId: jobExternalPublicationChanges.credentialId,
      clientId: jobExternalPublicationChanges.clientId,
    })
    .from(jobExternalPublicationChanges)
    .orderBy(asc(jobExternalPublicationChanges.version));
}

async function permissionRows() {
  return t.db.select().from(jobExternalPublications);
}

describe("get_job_external_publication", () => {
  it("reads the default permission, the readiness of the content, the posting version, the market publication time and the public URL built from the ONE path", async () => {
    const { client, close } = await connectedClient(await resolvedContext(apiSecret));
    try {
      const result = await call(client, "get_job_external_publication", { jobId: publishedJob });
      expect(result.isError).toBeFalsy();
      const output = result.structuredContent as {
        permission: Record<string, unknown>;
        readiness: { ready: boolean; items: { id: string; met: boolean }[] };
        postingVersion: number;
        publishedAt: string | null;
        publicUrl: string;
      };
      expect(output.permission).toMatchObject({
        jobId: publishedJob,
        mode: "market-only",
        version: 0,
        permissionStatus: "not-permitted",
        policyVersion: null,
        originalPublishedAt: null,
        validThrough: null,
        stopReason: null,
      });
      expect(output.readiness.ready).toBe(true);
      expect(output.postingVersion).toBe(1);
      expect(output.publishedAt).not.toBeNull();
      // AC2: the URL is publicJobPath joined to the configured origin — the
      // same function the web shows; the fixture pins both halves.
      expect(output.publicUrl).toBe(new URL(publicJobPath(publishedJob), PUBLIC_WEB_URL).href);
      expect(output.publicUrl).toBe(`${PUBLIC_WEB_URL}/public/jobs/${publishedJob}`);
    } finally {
      await close();
    }
  });

  it("reads a draft too (reads pass regardless of publication state) and reports readiness.ready false for a posting without an address — the unmet item named", async () => {
    const { client, close } = await connectedClient(await resolvedContext(apiSecret));
    try {
      const draft = await call(client, "get_job_external_publication", { jobId: draftJob });
      expect(draft.isError).toBeFalsy();
      expect((draft.structuredContent as { publishedAt: unknown }).publishedAt).toBeNull();

      const short = await call(client, "get_job_external_publication", { jobId: addresslessJob });
      const readiness = (
        short.structuredContent as {
          readiness: { ready: boolean; items: { id: string; met: boolean }[] };
        }
      ).readiness;
      expect(readiness.ready).toBe(false);
      expect(readiness.items.filter((item) => !item.met).map((item) => item.id)).toEqual([
        "employer_address",
      ]);
    } finally {
      await close();
    }
  });

  it("update_job_posting marks the posting ready through the same employer address field as the UI (AC9–10)", async () => {
    const { client, close } = await connectedClient(await resolvedContext(apiSecret));
    try {
      const before = await call(client, "get_job_external_publication", { jobId: addresslessJob });
      expect((before.structuredContent as { readiness: { ready: boolean } }).readiness.ready).toBe(
        false,
      );
      const updated = await call(client, "update_job_posting", {
        jobId: addresslessJob,
        expectedVersion: 1,
        posting: READY_POSTING,
      });
      expect(updated.isError).toBeFalsy();
      const after = await call(client, "get_job_external_publication", { jobId: addresslessJob });
      const output = after.structuredContent as {
        readiness: { ready: boolean };
        postingVersion: number;
      };
      expect(output.readiness.ready).toBe(true);
      expect(output.postingVersion).toBe(2);
    } finally {
      await close();
    }
  });

  it("without a configured web origin the URL stays the app-relative path", async () => {
    const ctx = await resolvedContext(apiSecret);
    const { publicWebUrl: _dropped, ...withoutOrigin } = ctx;
    for (const context of [withoutOrigin, { ...ctx, publicWebUrl: "ftp://operator.example" }]) {
      const { client, close } = await connectedClient(context);
      try {
        const result = await call(client, "get_job_external_publication", { jobId: publishedJob });
        expect((result.structuredContent as { publicUrl: string }).publicUrl).toBe(
          publicJobPath(publishedJob),
        );
      } finally {
        await close();
      }
    }
  });
});

describe("grant_job_external_publication — attribution (AC4)", () => {
  it.each(["2000-02-29T12:34Z", "2000-02-29T12:34+09:00", "2000-02-29T12:34-04:30"])(
    "accepts minute-precision publication input %s across the real MCP boundary",
    async (originalPublishedAt) => {
      const { client, close } = await connectedClient(await resolvedContext(apiSecret));
      try {
        const result = await call(client, "grant_job_external_publication", {
          ...grantArgs(publishedJob),
          originalPublishedAt,
        });
        expect(result.isError).toBeFalsy();
        expect(result.structuredContent).toMatchObject({
          changed: true,
          permission: { mode: "indexable" },
        });
        expect(await history()).toHaveLength(1);
      } finally {
        await close();
      }
    },
  );
  it("an api key grants through the choke and leaves an `api` history row naming api_credentials.id with no client", async () => {
    const { client, close } = await connectedClient(await resolvedContext(apiSecret));
    try {
      const result = await call(client, "grant_job_external_publication", grantArgs(publishedJob));
      expect(result.isError).toBeFalsy();
      const output = result.structuredContent as {
        changed: boolean;
        permission: Record<string, unknown>;
      };
      expect(output.changed).toBe(true);
      expect(output.permission).toMatchObject({
        mode: "indexable",
        version: 1,
        permissionStatus: "permitted",
        policyVersion: 1,
        originalPublishedAt: "2026-08-31T15:00:00.000000Z",
        stopReason: null,
      });
      expect(await history()).toEqual([
        {
          jobId: publishedJob,
          version: 1,
          operation: "grant",
          actorKind: "api",
          credentialId: apiCredentialId,
          clientId: null,
        },
      ]);
    } finally {
      await close();
    }
  });

  it("a staff OAuth token grants through the same choke and leaves an `oauth` row naming the token, its user and its client", async () => {
    const { client, close } = await connectedClient(await resolvedContext(oauthToken));
    try {
      const result = await call(client, "grant_job_external_publication", grantArgs(publishedJob));
      expect(result.isError).toBeFalsy();
      expect(await history()).toEqual([
        {
          jobId: publishedJob,
          version: 1,
          operation: "grant",
          actorKind: "oauth",
          credentialId: oauthTokenId,
          clientId: oauthClientId,
        },
      ]);
      const [row] = await permissionRows();
      expect(row?.mode).toBe("indexable");
    } finally {
      await close();
    }
  });
});

describe("grant_job_external_publication — refusals", () => {
  it("a stale permission version and a stale posting version refuse with the axis named, and no row moves (AC7)", async () => {
    const { client, close } = await connectedClient(await resolvedContext(apiSecret));
    try {
      const permission = await call(
        client,
        "grant_job_external_publication",
        grantArgs(publishedJob, { expectedPermissionVersion: 3 }),
      );
      expect(errorOf(permission)).toEqual({
        code: "version_conflict",
        details: { axis: "permission", expectedVersion: 3, latestVersion: 0 },
      });
      const posting = await call(
        client,
        "grant_job_external_publication",
        grantArgs(publishedJob, { expectedPostingVersion: 2 }),
      );
      expect(errorOf(posting)).toEqual({
        code: "version_conflict",
        details: { axis: "posting", expectedVersion: 2, latestVersion: 1 },
      });
      expect(await history()).toEqual([]);
      expect(await permissionRows()).toEqual([]);
    } finally {
      await close();
    }
  });

  it("a market-unpublished posting refuses job_not_published (AC8)", async () => {
    const { client, close } = await connectedClient(await resolvedContext(apiSecret));
    try {
      const result = await call(client, "grant_job_external_publication", grantArgs(draftJob));
      expect(errorOf(result)).toEqual({ code: "refused", reason: "job_not_published" });
      expect(await history()).toEqual([]);
    } finally {
      await close();
    }
  });

  it("a credential without posting:write is refused by the scope gate before any choke runs", async () => {
    const readOnly = issueKey({
      organizationId: org,
      personId: staffPersonId,
      subjectToken: staffSubjectToken,
      scopes: ["posting:read"],
    });
    const { client, close } = await connectedClient(await resolvedContext(readOnly.secret));
    try {
      const result = await call(client, "grant_job_external_publication", grantArgs(publishedJob));
      expect(errorOf(result)).toEqual({
        code: "forbidden",
        reason: "insufficient_scope",
        details: { requiredScope: "posting:write" },
      });
      const read = await call(client, "get_job_external_publication", { jobId: publishedJob });
      expect(read.isError).toBeFalsy();
    } finally {
      await close();
    }
  });
});

describe("the stable not_found (AC3, AC5)", () => {
  it("another organization's job, an assignee-only job the caller is not assigned to, and an unknown id answer the same not_found on all three tools", async () => {
    const { client, close } = await connectedClient(await resolvedContext(apiSecret));
    try {
      for (const jobId of [foreignJob, confidentialJob, randomUUID()]) {
        expect(errorOf(await call(client, "get_job_external_publication", { jobId }))).toEqual(
          NOT_FOUND,
        );
        expect(
          errorOf(await call(client, "grant_job_external_publication", grantArgs(jobId))),
        ).toEqual(NOT_FOUND);
        expect(
          errorOf(
            await call(client, "withdraw_job_external_publication", {
              jobId,
              expectedPermissionVersion: 0,
            }),
          ),
        ).toEqual(NOT_FOUND);
      }
      expect(await history()).toEqual([]);
    } finally {
      await close();
    }
  });

  it("an unbound service key reads the listing but its writes answer the same not_found — nobody to attribute the permission to, and no oracle about that", async () => {
    const unbound = issueKey({
      organizationId: org,
      personId: null,
      subjectToken: randomUUID(),
      scopes: ["*"],
    });
    const { client, close } = await connectedClient(await resolvedContext(unbound.secret));
    try {
      const read = await call(client, "get_job_external_publication", { jobId: publishedJob });
      expect(read.isError).toBeFalsy();
      const visible = await call(client, "grant_job_external_publication", grantArgs(publishedJob));
      const invisible = await call(client, "grant_job_external_publication", grantArgs(foreignJob));
      expect(errorOf(visible)).toEqual(NOT_FOUND);
      expect(errorOf(invisible)).toEqual(NOT_FOUND);
      expect(visible.content).toEqual(invisible.content);
      expect(await history()).toEqual([]);
    } finally {
      await close();
    }
  });
});

describe("authority re-verification inside the write (AC6)", () => {
  it("a key revoked after the connection resolved is refused by the choke's authority check, and no row is left", async () => {
    const ctx = await resolvedContext(apiSecret);
    const { client, close } = await connectedClient(ctx);
    try {
      revokeKey(apiSecret);
      const result = await call(client, "grant_job_external_publication", grantArgs(publishedJob));
      expect(errorOf(result)).toEqual({ code: "refused", reason: "authority_refused" });
      expect(await history()).toEqual([]);
      expect(await permissionRows()).toEqual([]);
    } finally {
      await close();
    }
  });

  it("an OAuth token that expired after the connection resolved is refused the same way on withdraw", async () => {
    const ctx = await resolvedContext(oauthToken);
    const { client, close } = await connectedClient(ctx);
    try {
      await call(client, "grant_job_external_publication", grantArgs(publishedJob));
      await t.db
        .update(staffAuthOauthAccessTokens)
        .set({ expiresAt: new Date(Date.now() - 1_000) })
        .where(eq(staffAuthOauthAccessTokens.id, oauthTokenId));
      const result = await call(client, "withdraw_job_external_publication", {
        jobId: publishedJob,
        expectedPermissionVersion: 1,
      });
      expect(errorOf(result)).toEqual({ code: "refused", reason: "authority_refused" });
      expect(await history()).toHaveLength(1);
    } finally {
      await close();
    }
  });
});

describe("withdraw_job_external_publication (AC12)", () => {
  it("withdraws through the choke: not-permitted with stopReason withdrawn, jobs.published_at untouched, a second withdraw a no-op", async () => {
    const { client, close } = await connectedClient(await resolvedContext(oauthToken));
    try {
      const before = first(await t.db.select().from(jobs).where(eq(jobs.id, publishedJob)));
      await call(client, "grant_job_external_publication", grantArgs(publishedJob));
      const withdrawn = await call(client, "withdraw_job_external_publication", {
        jobId: publishedJob,
        expectedPermissionVersion: 1,
      });
      expect(withdrawn.isError).toBeFalsy();
      const output = withdrawn.structuredContent as {
        changed: boolean;
        permission: Record<string, unknown>;
      };
      expect(output.changed).toBe(true);
      expect(output.permission).toMatchObject({
        mode: "market-only",
        version: 2,
        permissionStatus: "not-permitted",
        stopReason: "withdrawn",
        // The stated dates are retained for the next listing.
        originalPublishedAt: "2026-08-31T15:00:00.000000Z",
      });
      const after = first(await t.db.select().from(jobs).where(eq(jobs.id, publishedJob)));
      expect(after.publishedAt).toEqual(before.publishedAt);
      expect((await history()).map((row) => [row.operation, row.actorKind])).toEqual([
        ["grant", "oauth"],
        ["withdraw", "oauth"],
      ]);

      const again = await call(client, "withdraw_job_external_publication", {
        jobId: publishedJob,
        expectedPermissionVersion: 2,
      });
      expect((again.structuredContent as { changed: boolean }).changed).toBe(false);
      expect(await history()).toHaveLength(2);

      const stale = await call(client, "withdraw_job_external_publication", {
        jobId: publishedJob,
        expectedPermissionVersion: 1,
      });
      expect(errorOf(stale)).toEqual({
        code: "version_conflict",
        details: { axis: "permission", expectedVersion: 1, latestVersion: 2 },
      });
    } finally {
      await close();
    }
  });
});

/**
 * The seat check in front of the three tools (ADR-0105), over credentials
 * resolved the way the transport resolves them: the write seam already
 * refuses an evaluator's permission, and the read never asked.
 */
describe("the seat of the person the connection is bound to", () => {
  it.each([
    ["a staff OAuth token", () => oauthToken],
    ["a key bound to the person", () => apiSecret],
  ])(
    "%s: a member grants; moved to the evaluator seat, the SAME connection neither reads nor writes; moved back, it withdraws",
    async (_, secret) => {
      const { client, close } = await connectedClient(await resolvedContext(secret()));
      const seat = (role: "member" | "evaluator") =>
        changeOrgMemberRole(t.db, { organizationId: org }, { personId: staffPersonId, role });
      const withdraw = () =>
        call(client, "withdraw_job_external_publication", {
          jobId: publishedJob,
          expectedPermissionVersion: 1,
        });
      const restricted = (requiredScope: string) => ({
        code: "forbidden",
        reason: "seat_restricted",
        details: { requiredScope },
      });
      try {
        const granted = await call(
          client,
          "grant_job_external_publication",
          grantArgs(publishedJob),
        );
        expect(granted.isError).toBeFalsy();

        await seat("evaluator");
        const read = await call(client, "get_job_external_publication", { jobId: publishedJob });
        expect(errorOf(read)).toEqual(restricted("posting:read"));
        expect(errorOf(await withdraw())).toEqual(restricted("posting:write"));
        const regrant = await call(
          client,
          "grant_job_external_publication",
          grantArgs(publishedJob, { expectedPermissionVersion: 1 }),
        );
        expect(errorOf(regrant)).toEqual(restricted("posting:write"));
        expect((await history()).map((row) => row.operation)).toEqual(["grant"]);

        await seat("member");
        expect((await withdraw()).isError).toBeFalsy();
        expect((await history()).map((row) => row.operation)).toEqual(["grant", "withdraw"]);
      } finally {
        await close();
      }
    },
  );
});

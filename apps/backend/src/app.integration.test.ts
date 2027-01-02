import { randomUUID } from "node:crypto";
import { createServer, type Server } from "node:http";
import { createMemoryRateLimiter } from "@matchwire/cache";
import type { AddressInfo } from "node:net";
import {
  candidateAuthOauthAccessTokens,
  profileImportSources,
  candidateAuthOauthClients,
  candidateAuthUsers,
  chunks,
  closeDb,
  grantConsent,
  withdrawConsent,
  impressions,
  jobs,
  organizations,
  orgMemberships,
  persons,
  revokeOAuthConnectionForPerson,
  staffAuthOauthAccessTokens,
  staffAuthOauthClients,
  staffAuthUsers,
  hashOAuthToken,
} from "@matchwire/db";
import { createTestDb, first, type TestDb, truncateAll } from "@matchwire/db/testing";
import {
  type BearerKeyExtension,
  type BearerKeyResolution,
  bearerKeyExtensionSlot,
  type EditionRegistry,
  editionMetadataSlot,
  type McpActivity,
  mcpActivitySlot,
  anonymousProfileReturnSlot,
  type AnonymousProfileReturn,
  type HttpRouteContribution,
  httpRouteBundleSlot,
  loadEdition,
} from "@matchwire/edition";
import {
  loadInlineEdition,
  type OneBearerKeyExtension,
  oneAfterCommitHook,
  oneBearerKeyExtension,
  oneHttpRoute,
  resetEditionState,
} from "@matchwire/edition/testing";
import {
  type CandidateProfile,
  candidateProfileSchema,
  type JobPosting,
  jobPostingSchema,
  matchProposalSchema,
  searchHitSchema,
  CANDIDATE_PROFILE_VERSION,
  JOB_POSTING_VERSION,
} from "@matchwire/schema";
import {
  Client,
  ProtocolErrorCode,
  StreamableHTTPClientTransport,
} from "@modelcontextprotocol/client";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { z } from "zod";
import { listenForTests } from "./testing/listen-for-tests";

// Identical documents in both organizations make the count reveal which rows a credential can
// see.

const SKILL = "React/Next.js, TypeScript";
const SUMMARY = "Builds resilient services.";
const SUBJECT_A = "aaaa1111-1111-4111-8111-111111111111";
const SUBJECT_B = "bbbb2222-2222-4222-8222-222222222222";
const METADATA = { name: "test-ee", version: "0.0.0" };

const issuedKeys = new Map<string, BearerKeyResolution>();
let keyExtension: OneBearerKeyExtension;

function issueKey(key: Omit<BearerKeyResolution, "credentialId">): { secret: string; id: string } {
  const id = randomUUID();
  const secret = `key-${randomUUID()}`;
  issuedKeys.set(secret, { ...key, credentialId: id });
  return { secret, id };
}

function revokeKey(secret: string): void {
  issuedKeys.delete(secret);
}

/** Boot a fake EE that answers the key slot from `issuedKeys`, plus whatever `also` registers. */
async function bootWithKeys(also?: (registry: EditionRegistry) => void): Promise<void> {
  keyExtension = oneBearerKeyExtension(({ secret }) => issuedKeys.get(secret) ?? null);
  await loadInlineEdition((registry: EditionRegistry) => {
    registry.register(editionMetadataSlot, METADATA);
    registry.register(bearerKeyExtensionSlot, keyExtension);
    also?.(registry);
  });
}

function resume(): CandidateProfile {
  return candidateProfileSchema.parse({
    schemaVersion: CANDIDATE_PROFILE_VERSION,
    basics: { name: "Aiko Tanaka", label: "Backend Developer", summary: SUMMARY },
    skills: [{ name: SKILL }],
    // Work experience satisfies the readiness check.
    work: [{ name: "Acme", position: "Engineer" }],
    // The eligibility seam gates on desired locations and intentions too.
    desiredLocations: ["JP"],
    mobility: "open_to_move",
    openToWork: true,
  });
}

function posting(employerName = "matchwire"): JobPosting {
  return jobPostingSchema.parse({
    schemaVersion: JOB_POSTING_VERSION,
    title: "Frontend Craftsperson",
    description: SUMMARY,
    hiringOrganization: { name: employerName },
    skills: [SKILL],
  });
}

/** Deterministic unit vector on a text-derived axis (identical text → aligned). */
function embeddingFor(text: string): number[] {
  let hash = 0;
  for (const char of text) hash = (hash * 31 + char.charCodeAt(0)) >>> 0;
  const vector = new Array<number>(1536).fill(0);
  vector[hash % 1536] = 1;
  return vector;
}

const fakeEmbedder = {
  embed: async (texts: string[]): Promise<number[][]> => texts.map(embeddingFor),
};

/** OpenAI-compatible /embeddings stub, so rag's real embed path works key-free. */
function startEmbeddingsStub(): Promise<Server> {
  const stub = createServer((req, res) => {
    let body = "";
    req.on("data", (chunk: string) => {
      body += chunk;
    });
    req.on("end", () => {
      const { input } = JSON.parse(body) as { input: string[] };
      res.setHeader("content-type", "application/json");
      res.end(
        JSON.stringify({
          object: "list",
          data: input.map((text, index) => ({
            object: "embedding",
            embedding: embeddingFor(text),
            index,
          })),
          model: "stub",
          usage: { prompt_tokens: 0, total_tokens: 0 },
        }),
      );
    });
  });
  return new Promise((resolve) => stub.listen(0, "127.0.0.1", () => resolve(stub)));
}

let t: TestDb;
let embeddingsStub: Server;
let appServer: Server;
let base: string;
// Imported DYNAMICALLY after the env is set: @ai-sdk/openai captures
// OPENAI_BASE_URL / OPENAI_API_KEY when the provider module loads, and
// @matchwire/rag pulls it in at import time.
let createApp: typeof import("./app").createApp;
let reindexPerson: typeof import("@matchwire/rag").reindexPerson;
let reindexJob: typeof import("@matchwire/rag").reindexJob;
let ragSearch: typeof import("@matchwire/rag").search;
let precomputeAllForTest: typeof import("@matchwire/rag/testing").precomputeAllForTest;
// Same reason: `@matchwire/mcp` loads `@matchwire/rag` with it.
let toolErrorEnvelopeOf: typeof import("@matchwire/mcp").toolErrorEnvelopeOf;
let renderHostRefusal: typeof import("@matchwire/mcp").renderHostRefusal;
/** What an entrance writes for a refusal: the envelope, and its sentence in English. */
const spoken = (refusal: import("@matchwire/mcp").HostRefusal) => ({
  error: refusal,
  message: renderHostRefusal(refusal),
});
const unauthenticated = () => spoken({ code: "forbidden", reason: "unauthenticated" });

beforeAll(async () => {
  t = await createTestDb();
  // getDb() (backend + rag + mcp) builds lazily from DATABASE_URL — point it
  // at the cloned per-file database BEFORE the first request.
  process.env.DATABASE_URL = t.url;
  embeddingsStub = await startEmbeddingsStub();
  const { port: stubPort } = embeddingsStub.address() as AddressInfo;
  process.env.OPENAI_BASE_URL = `http://127.0.0.1:${stubPort}`;
  process.env.OPENAI_API_KEY = "stub-key";
  ({ reindexPerson, reindexJob, search: ragSearch } = await import("@matchwire/rag"));
  ({ precomputeAllForTest } = await import("@matchwire/rag/testing"));
  ({ toolErrorEnvelopeOf, renderHostRefusal } = await import("@matchwire/mcp"));
  ({ createApp } = await import("./app"));
  // Every test in this file shares this one app. The limiter's own
  // behaviour has its suite (ratelimit.test.ts); here the app gets its own
  // in-process limiter with a budget no file-wide call count reaches, so a
  // later test never pays for an earlier test's calls.
  ({ server: appServer, base } = await listenForTests(
    createApp({
      rateLimiter: createMemoryRateLimiter({ requests: 100_000, window: "60 s" }),
    }),
  ));
});

afterAll(async () => {
  await new Promise<void>((resolve) => appServer.close(() => resolve()));
  await new Promise<void>((resolve) => embeddingsStub.close(() => resolve()));
  // End the cached app-side pool before force-dropping the cloned database.
  await closeDb();
  await t.drop();
});

interface Organization {
  id: string;
  name: string;
  personId: string;
  /** The person's opaque subject_token — the impressions itemRef (ADR-0064). */
  personToken: string;
  jobId: string;
  secret: string;
}

let orgA: Organization;
let orgB: Organization;

async function seedOrg(name: string, subjectToken: string): Promise<Organization> {
  const organization = first(await t.db.insert(organizations).values({ name }).returning()).id;
  const resumeDoc = resume();
  const person = first(
    await t.db
      .insert(persons)
      .values({ name: resumeDoc.basics.name ?? "", resume: resumeDoc })
      .returning(),
  );
  await reindexPerson(t.db, { personId: person.id }, fakeEmbedder);
  const jobDoc = posting();
  const job = first(
    await t.db
      .insert(jobs)
      .values({
        organizationId: organization,
        title: jobDoc.title,
        posting: jobDoc,
        // Only published postings are visible to matching.
        publishedAt: new Date(),
      })
      .returning(),
  );
  await reindexJob(t.db, { organizationId: organization, jobId: job.id }, fakeEmbedder);
  const minted = issueKey({
    organizationId: organization,
    subjectToken,
    scopes: ["*"],
    personId: null,
  });
  return {
    id: organization,
    name,
    personId: person.id,
    personToken: person.subjectToken,
    jobId: job.id,
    secret: minted.secret,
  };
}

beforeEach(async () => {
  await truncateAll(t.db);
  issuedKeys.clear();
  await bootWithKeys();
  orgA = await seedOrg("organization A", SUBJECT_A);
  orgB = await seedOrg("organization B", SUBJECT_B);
  // The ADR-0200 fold would drop below-full person hits from the employer
  // search arms; these suites assert transport/scoping mechanics, so both
  // persons open themselves to both organizations.
  for (const person of [orgA, orgB]) {
    for (const grantee of [orgA.id, orgB.id]) {
      await grantConsent(t.db, {
        personId: person.personId,
        actorPersonId: person.personId,
        granteeOrganizationId: grantee,
        level: "full",
      });
    }
  }
  // The match surfaces serve the STORED rankings (ADR-0072): warm every
  // seeded owner before any request.
  await precomputeAllForTest(t.db);
});

async function mcpClient(secret: string, path: "/mcp" | "/mcp/org" = "/mcp", gpc = false) {
  const transport = new StreamableHTTPClientTransport(new URL(`${base}${path}`), {
    requestInit: { headers: { authorization: `Bearer ${secret}`, ...(gpc && { "Sec-GPC": "1" }) } },
  });
  const client = new Client({ name: "int-test-client", version: "0.0.0" });
  await client.connect(transport);
  return { client, close: () => client.close() };
}

/**
 * Mint an OAuth token row the way the candidate-realm consent flow does
 * (person-bound via candidate_auth_users, the opaque token stored as its
 * SHA-256, scopes as the plugin's array) — the AS-side flow itself is covered in
 * `apps/web/app/auth/mcp-oauth.integration.test.ts`; here the RESOURCE
 * SERVER accepts the result through the second resolution path.
 */
async function mintOAuthToken(
  personId: string,
  scopes: string,
  options: { expiresInMs?: number } = {},
): Promise<string> {
  const user = first(
    await t.db
      .insert(candidateAuthUsers)
      .values({ personId, name: "OAuth Candidate", email: `oauth-${personId}@example.com` })
      .returning(),
  );
  const client = first(
    await t.db
      .insert(candidateAuthOauthClients)
      .values({
        name: "Example MCP Client",
        clientId: `client-${personId}`,
        redirectUris: ["https://client.example/callback"],
      })
      .returning(),
  );
  const accessToken = `oauth-at-${personId}`;
  await t.db.insert(candidateAuthOauthAccessTokens).values({
    token: hashOAuthToken(accessToken),
    expiresAt: new Date(Date.now() + (options.expiresInMs ?? 60_000)),
    clientId: client.clientId,
    userId: user.id,
    scopes: scopes.split(" "),
  });
  return accessToken;
}

// A staff token identifies a person and resolves the organization through staff_auth_users.
async function mintStaffOAuthToken(
  organizationId: string,
  scopes: string,
  // The seat the staff member holds on the organization's roster; `null` is a
  // staff account whose person was removed from it.
  role: "member" | "evaluator" | null = "member",
): Promise<{ token: string; personId: string; personToken: string }> {
  const person = first(
    await t.db.insert(persons).values({ name: "Org Staff", resume: resume() }).returning(),
  );
  if (role !== null) {
    await t.db.insert(orgMemberships).values({ organizationId, personId: person.id, role });
  }
  const user = first(
    await t.db
      .insert(staffAuthUsers)
      .values({
        personId: person.id,
        organizationId,
        name: "Org Staff",
        email: `staff-${person.id}@example.com`,
      })
      .returning(),
  );
  const client = first(
    await t.db
      .insert(staffAuthOauthClients)
      .values({
        name: "Example Org MCP Client",
        clientId: `org-client-${person.id}`,
        redirectUris: ["https://client.example/callback"],
      })
      .returning(),
  );
  const token = `staff-oauth-at-${person.id}`;
  await t.db.insert(staffAuthOauthAccessTokens).values({
    token: hashOAuthToken(token),
    expiresAt: new Date(Date.now() + 60_000),
    clientId: client.clientId,
    userId: user.id,
    scopes: scopes.split(" "),
  });
  return { token, personId: person.id, personToken: person.subjectToken };
}

/**
 * The organization a SHOWN job belongs to. An exposure is a record of what was
 * shown, not of who was looking, so `impressions.organization_id` on a job row
 * is the posting's owner even when the reader belongs elsewhere (or, for a
 * candidate, nowhere at all).
 */
function jobOwnerOf(itemRef: string | undefined): Organization {
  if (itemRef === orgA.jobId) return orgA;
  if (itemRef === orgB.jobId) return orgB;
  throw new Error(`not a seeded job ref: ${itemRef}`);
}

async function post(path: string, body: unknown, secret?: string) {
  return await fetch(`${base}${path}`, {
    method: "POST",
    headers: {
      "content-type": "application/json",
      ...(secret === undefined ? {} : { authorization: `Bearer ${secret}` }),
    },
    body: JSON.stringify(body),
  });
}

describe("organization scoping end-to-end over /mcp", () => {
  it("announces the anonymous side of a mixed match page unless the request carries GPC", async () => {
    const hook = oneAfterCommitHook<AnonymousProfileReturn>();
    await bootWithKeys((registry) => registry.register(anonymousProfileReturnSlot, [hook]));
    await withdrawConsent(t.db, {
      personId: orgB.personId,
      actorPersonId: orgB.personId,
      granteeOrganizationId: orgA.id,
    });
    for (const gpc of [false, true]) {
      const { client, close } = await mcpClient(orgA.secret, "/mcp/org", gpc);
      try {
        const result = await client.callTool({ name: "match", arguments: { jobId: orgA.jobId } });
        // Over HTTP too, the result starts with the mark on the candidates'
        // text, in the structured copy and in the text block.
        expect(Object.keys(result.structuredContent ?? {})[0]).toBe("otherPartyText");
        expect((result.content as Array<{ text: string }>)[0]?.text).toMatch(
          /^\{\s*"otherPartyText"/,
        );
        const { proposals } = z
          .object({ proposals: z.array(matchProposalSchema) })
          .parse(result.structuredContent);
        expect(proposals.map(({ candidate }) => "basics" in candidate).sort()).toEqual([
          false,
          true,
        ]);
      } finally {
        await close();
      }
      expect(hook.calls).toEqual([
        {
          channel: "mcp",
          surface: "match",
          personToken: orgB.personToken,
          organizationId: orgA.id,
          occurredAt: expect.any(String),
        },
      ]);
    }
  });
  it("match under a candidate's own credential spans the market and logs each job under ITS OWN organization", async () => {
    const token = await mintOAuthToken(orgA.personId, "search:read");
    const { client, close } = await mcpClient(token);
    try {
      const result = await client.callTool({
        name: "match",
        arguments: { personId: orgA.personId },
      });
      expect(result.isError).toBeFalsy();
      const { proposals } = z
        .object({ proposals: z.array(matchProposalSchema) })
        .parse(result.structuredContent);
      expect(proposals).toHaveLength(2);
      // Both saved postings are identical. The employer name follows the job's owner.
      for (const proposal of proposals) {
        expect(proposal.job).toEqual(posting(jobOwnerOf(proposal.itemRef).name));
      }
      expect(proposals.map((proposal) => proposal.itemRef).sort()).toEqual(
        [orgA.jobId, orgB.jobId].sort(),
      );
    } finally {
      await close();
    }

    const logged = await t.db.select().from(impressions);
    expect(logged).toHaveLength(2);
    for (const row of logged) {
      expect(row).toMatchObject({
        organizationId: jobOwnerOf(row.itemRef).id,
        viewerToken: orgA.personToken,
        surface: "mcp:match",
      });
    }
    expect(logged.map((row) => row.itemRef).sort()).toEqual([orgA.jobId, orgB.jobId].sort());
  });

  // Both people granted access and match the query. Returning only jobs therefore tests
  // the search restriction even when the index also contains matching profiles.
  it("search under each org's credential sees the service-global postings only, never the persons that match the same text", async () => {
    for (const [organization, subject] of [
      [orgA, SUBJECT_A],
      [orgB, SUBJECT_B],
    ] as const) {
      const { client, close } = await mcpClient(organization.secret);
      try {
        const result = await client.callTool({
          name: "search",
          arguments: { query: SUMMARY },
        });
        expect(result.isError).toBeFalsy();
        const { results } = z
          .object({ results: z.array(searchHitSchema) })
          .parse(result.structuredContent);
        expect(results.length).toBeGreaterThan(0);
        // Retrieval is service-global (single shared marketplace): both
        // orgs' identical posting text surfaces under either credential —
        // and nothing but postings does.
        for (const hit of results) {
          expect(hit.ownerType).toBe("job");
          expect([orgA.jobId, orgB.jobId]).toContain(hit.ownerId);
        }
        const owners = results.map((hit) => hit.ownerId);
        expect(owners).toContain(orgA.jobId);
        expect(owners).toContain(orgB.jobId);
        expect(owners).not.toContain(orgA.personId);
        expect(owners).not.toContain(orgB.personId);
      } finally {
        await close();
      }

      // Every returned hit's owner is logged, one row per distinct owner. An
      // exposure is filed under WHAT was shown, so every row is a job row
      // carrying the job's own organization — and no row names a person's
      // subject_token, because no person was shown.
      const logged = (await t.db.select().from(impressions)).filter(
        (row) => row.viewerToken === subject,
      );
      expect(logged.length).toBeGreaterThan(0);
      for (const row of logged) {
        expect(row).toMatchObject({ surface: "mcp:search", viewerToken: subject, itemKind: "job" });
        expect([orgA.jobId, orgB.jobId]).toContain(row.itemRef);
        expect(row.organizationId).toBe(jobOwnerOf(row.itemRef).id);
      }
      expect(logged.map((row) => row.itemRef).sort()).toEqual([orgA.jobId, orgB.jobId].sort());
      const personTokens = [orgA.personToken, orgB.personToken];
      expect(logged.some((row) => personTokens.includes(row.itemRef))).toBe(false);
    }

    // Non-vacuity: the seam's person lane does hold matching person chunks for
    // this very query — the arm is closed at the boundary, not by an empty
    // corpus.
    const personHits = await ragSearch(
      t.db,
      { organizationId: orgA.id },
      { query: SUMMARY, source: "resume", viewerToken: SUBJECT_A, surface: "mcp:search" },
    );
    expect([...new Set(personHits.map((hit) => hit.ownerId))].sort()).toEqual(
      [orgA.personId, orgB.personId].sort(),
    );
  });

  it("search returns and logs published jobs only, the same for a company's own key, another company's key and a candidate", async () => {
    // No drizzle-orm dependency in the backend, so the update is plain SQL.
    await t.pool.query("UPDATE jobs SET published_at = NULL WHERE id = $1", [orgB.jobId]);
    const stored = await t.db.select({ ownerId: chunks.ownerId }).from(chunks);
    expect(stored.map((row) => row.ownerId)).toContain(orgB.jobId);
    const candidateToken = await mintOAuthToken(orgA.personId, "search:read");

    for (const secret of [orgB.secret, orgA.secret, candidateToken]) {
      const { client, close } = await mcpClient(secret);
      try {
        const result = await client.callTool({ name: "search", arguments: { query: SUMMARY } });
        expect(result.isError).toBeFalsy();
        const { results } = z
          .object({ results: z.array(searchHitSchema) })
          .parse(result.structuredContent);
        expect([...new Set(results.map((hit) => hit.ownerId))]).toEqual([orgA.jobId]);
      } finally {
        await close();
      }
    }

    const logged = await t.db.select().from(impressions);
    expect(logged.map((row) => row.itemRef)).toEqual([orgA.jobId, orgA.jobId, orgA.jobId]);
    expect(new Set(logged.map((row) => row.viewerToken))).toEqual(
      new Set([SUBJECT_B, SUBJECT_A, orgA.personToken]),
    );
  });

  it("an employer credential asking search for person chunks is refused by input validation and logs nothing", async () => {
    const { client, close } = await mcpClient(orgA.secret);
    try {
      const result = await client.callTool({
        name: "search",
        arguments: { query: SUMMARY, source: "resume" },
      });
      expect(result.isError).toBe(true);
      const [content] = result.content as Array<{ type: string; text: string }>;
      expect(content?.text).toContain("Input validation error");
      expect(result.structuredContent).toBeUndefined();
    } finally {
      await close();
    }
    expect(await t.db.select().from(impressions)).toHaveLength(0);
  });
});

describe("stateless single-shot tools/call over raw HTTP", () => {
  it("answers a bearer-only tools/call POST — no session headers, no prior initialize — with a JSON-RPC result", async () => {
    // The ATS recipe in the EE module's docs calls an MCP entrance with curl:
    // one self-contained POST per tool call.
    // This test IS that curl example's shape — if the transport ever grows a
    // session requirement, the recipe breaks here first.
    const res = await fetch(`${base}/mcp`, {
      method: "POST",
      headers: {
        authorization: `Bearer ${orgA.secret}`,
        "content-type": "application/json",
        accept: "application/json, text/event-stream",
      },
      body: JSON.stringify({
        jsonrpc: "2.0",
        id: 1,
        method: "tools/call",
        params: { name: "list_notification_deliveries", arguments: {} },
      }),
    });
    expect(res.status).toBe(200);
    // The stateless transport streams the response as a one-event SSE body —
    // exactly what the documented curl invocation prints.
    expect(res.headers.get("content-type")).toContain("text/event-stream");
    const events = (await res.text())
      .split("\n")
      .filter((line) => line.startsWith("data: "))
      .map((line) => JSON.parse(line.slice("data: ".length)) as Record<string, unknown>);
    expect(events).toHaveLength(1);
    const response = events[0] as {
      jsonrpc: string;
      id: number;
      error?: unknown;
      result?: { isError?: boolean; structuredContent?: { deliveries?: unknown[] } };
    };
    expect(response).toMatchObject({ jsonrpc: "2.0", id: 1 });
    expect(response.error).toBeUndefined();
    expect(response.result?.isError).toBeFalsy();
    // A real tool result came back (the organization has no deliveries yet).
    expect(response.result?.structuredContent?.deliveries).toEqual([]);
  });
});

describe("credential lifecycle over /mcp", () => {
  it("a REVOKED credential is a real 401 (stateless — next resolution)", async () => {
    const minted = issueKey({
      organizationId: orgA.id,
      subjectToken: SUBJECT_A,
      scopes: ["*"],
      personId: null,
    });
    const before = await post(
      "/mcp",
      { jsonrpc: "2.0", id: 1, method: "initialize", params: {} },
      minted.secret,
    );
    expect(before.status).not.toBe(401);

    revokeKey(minted.secret);
    const mcp = await post(
      "/mcp",
      { jsonrpc: "2.0", id: 1, method: "initialize", params: {} },
      minted.secret,
    );
    expect(mcp.status).toBe(401);
  });

  it("returns the same 401 for unknown and no-longer-live credentials", async () => {
    // The store answers one null for unknown, revoked and expired alike
    // (pinned beside the store); the entrances answer one 401 for that null.
    const gone = issueKey({
      organizationId: orgA.id,
      subjectToken: SUBJECT_A,
      scopes: ["*"],
      personId: null,
    });
    revokeKey(gone.secret);
    for (const secret of [gone.secret, "key-never-issued"]) {
      const mcp = await post(
        "/mcp",
        { jsonrpc: "2.0", id: 1, method: "initialize", params: {} },
        secret,
      );
      expect(mcp.status).toBe(401);
      expect(mcp.headers.get("www-authenticate")).toBe("Bearer");
    }
  });
});

describe("MCP OAuth access tokens on the same seam", () => {
  it("checks the current grant and realm on each file call", async ({ onTestFinished }) => {
    let writes = 0;
    const bucket = await listenForTests(
      createServer((req, res) => {
        writes++;
        req.resume();
        res.end();
      }),
    );
    onTestFinished(() => {
      vi.unstubAllEnvs();
      bucket.server.close();
    });
    vi.stubEnv("S3_ENDPOINT", bucket.base);
    vi.stubEnv("S3_FORCE_PATH_STYLE", "true");
    for (const key of ["S3_ACCESS_KEY_ID", "S3_SECRET_ACCESS_KEY", "S3_BUCKET"])
      vi.stubEnv(key, "fixture");
    const jobs = async () =>
      (
        await t.pool.query(
          "SELECT id FROM graphile_worker.jobs WHERE task_identifier LIKE 'profile_import:%' ORDER BY id",
        )
      ).rows;
    const initialJobs = await jobs();
    const file = {
      name: "cv.json",
      base64: Buffer.from('{"basics":{"name":"Draft"}}').toString("base64"),
    };
    const body = {
      jsonrpc: "2.0",
      id: 1,
      method: "tools/call",
      params: { name: "register_material", arguments: { file } },
    };
    const read = await mintOAuthToken(orgA.personId, "material:read");
    const write = await mintOAuthToken(orgB.personId, "material:write");
    const staff = await mintStaffOAuthToken(orgA.id, "material:write", "member");
    const { client, close } = await mcpClient(staff.token, "/mcp/org");
    try {
      expect((await client.listTools()).tools.map((t) => t.name)).not.toContain(
        "register_material",
      );
      // The employer entrance never registers this tool, so the SDK
      // rejects the JSON-RPC request before a tool can return a result.
      await expect(client.callTool(body.params)).rejects.toMatchObject({
        code: ProtocolErrorCode.InvalidParams,
      });
    } finally {
      await close();
    }
    expect((await post("/mcp", body, read)).status).toBe(403);
    expect(writes).toBe(0);
    expect(await jobs()).toEqual(initialJobs);
    expect(await t.db.select().from(profileImportSources)).toEqual([]);
    const owner = await mcpClient(write);
    try {
      expect((await owner.client.callTool(body.params)).structuredContent).toMatchObject({
        material: { hasStoredOriginal: true },
      });
    } finally {
      await owner.close();
    }
    expect(writes).toBe(1);
    const registeredJobs = await jobs();
    expect(registeredJobs.length).toBeGreaterThan(initialJobs.length);
    await t.db.update(candidateAuthOauthAccessTokens).set({ scopes: ["material:read"] });
    expect((await post("/mcp", body, write)).status).toBe(403);
    await revokeOAuthConnectionForPerson(t.db, orgB.personId, `client-${orgB.personId}`);
    expect((await post("/mcp", body, write)).status).toBe(401);
    expect(writes).toBe(1);
    expect(await jobs()).toEqual(registeredJobs);
    expect(await t.db.select().from(profileImportSources)).toMatchObject([
      { personId: orgB.personId, kind: "file_json_resume" },
    ]);
  });

  it("an OAuth token lists tools and calls in-scope tools; the bound persona reaches candidate-subject tools", async () => {
    const token = await mintOAuthToken(orgA.personId, "search:read intent:read openid");
    const { client, close } = await mcpClient(token);
    try {
      // Listed FIRST, the way a real host connects: from here on the SDK
      // client checks every result carrying structuredContent against the
      // listed output schema, and a refusal carries none — its envelope rides
      // the last content block.
      const tools = await client.listTools();
      expect(tools.tools.map((tool) => tool.name)).toContain("search");
      const foreign = await client.callTool({
        name: "list_availability",
        arguments: { personId: orgB.personId },
      });
      expect(foreign.isError).toBe(true);
      expect(toolErrorEnvelopeOf(foreign)).toMatchObject({
        error: { code: "forbidden", reason: "persona_mismatch" },
      });
      const resumes = await client.callTool({
        name: "search",
        arguments: { query: SUMMARY, source: "resume" },
      });
      expect(resumes.isError).toBe(true);
      expect((resumes.content as Array<{ text: string }>)[0]?.text).toContain(
        "Input validation error",
      );
      expect(resumes.structuredContent).toBeUndefined();
      // The job arm is the candidate's own market read and stays open — named
      // or omitted, since the postings are the only kind.
      for (const args of [{ query: SUMMARY, source: "job" }, { query: SUMMARY }]) {
        const searched = await client.callTool({ name: "search", arguments: args });
        expect(searched.isError).toBeFalsy();
        const { results } = z
          .object({ results: z.array(searchHitSchema) })
          .parse(searched.structuredContent);
        expect(results.length).toBeGreaterThan(0);
        for (const hit of results) expect(hit.ownerType).toBe("job");
        // The postings are companies' text, so the candidate's agent reads
        // the mark first.
        expect(Object.keys(searched.structuredContent ?? {})[0]).toBe("otherPartyText");
        expect((searched.content as Array<{ text: string }>)[0]?.text).toMatch(
          /^\{\s*"otherPartyText"/,
        );
      }
      // Person-bound: the token acts AS its candidate on a binding-required
      // tool with zero changes to the enforcement point.
      const own = await client.callTool({
        name: "list_availability",
        arguments: { personId: orgA.personId },
      });
      expect(own.isError).toBeFalsy();
    } finally {
      await close();
    }
  });

  it("expired, revoked (stamped by the panel's choke), and unknown OAuth tokens are the same 401 as Bearer-key failures", async () => {
    const expired = await mintOAuthToken(orgA.personId, "search:read", { expiresInMs: -1000 });
    const initialize = { jsonrpc: "2.0", id: 1, method: "initialize", params: {} };
    for (const token of [expired, "oauth-at-never-minted"]) {
      const res = await post("/mcp", initialize, token);
      expect(res.status).toBe(401);
      expect(res.headers.get("www-authenticate")).toBe("Bearer");
      expect(await res.json()).toEqual(unauthenticated());
    }
    const live = await mintOAuthToken(orgB.personId, "search:read");
    expect((await post("/mcp", initialize, live)).status).not.toBe(401);
    await revokeOAuthConnectionForPerson(t.db, orgB.personId, `client-${orgB.personId}`);
    expect(await t.db.select().from(candidateAuthOauthAccessTokens)).not.toHaveLength(0);
    const revoked = await post("/mcp", initialize, live);
    expect(revoked.status).toBe(401);
    expect(revoked.headers.get("www-authenticate")).toBe("Bearer");
  });

  // A candidate can authenticate before the first employer joins.
  describe("on an install with zero organizations", () => {
    let orglessToken: string;

    beforeEach(async () => {
      await truncateAll(t.db);
      const doc = resume();
      const person = first(
        await t.db
          .insert(persons)
          .values({ name: doc.basics.name ?? "", resume: doc })
          .returning(),
      );
      orglessToken = await mintOAuthToken(person.id, "search:read");
      expect(await t.db.select().from(organizations)).toHaveLength(0);
    });

    it("serves /mcp for the same token, with the candidate realm's tool listing", async () => {
      const { client, close } = await mcpClient(orglessToken);
      try {
        const tools = await client.listTools();
        expect(tools.tools.map((tool) => tool.name)).toContain("search");
        // An employer-subject tool stays absent: zero organizations changes
        // the realm filter not at all (ADR-0171).
        expect(tools.tools.map((tool) => tool.name)).not.toContain("list_job_postings");
      } finally {
        await close();
      }
    });
  });
});

describe("realm-split MCP resources", () => {
  /** Run `fn` with the discovery env pair set, restoring the dark default. */
  async function withDiscoveryEnv(fn: () => Promise<void>) {
    process.env.MW_PUBLIC_BACKEND_URL = "https://api.example";
    process.env.MW_PUBLIC_WEB_URL = "https://app.example";
    try {
      await fn();
    } finally {
      delete process.env.MW_PUBLIC_BACKEND_URL;
      delete process.env.MW_PUBLIC_WEB_URL;
    }
  }

  it("serves BOTH well-known documents over real HTTP, each advertising its own AS and vocabulary (AC3)", async () => {
    await withDiscoveryEnv(async () => {
      const candidate = await fetch(`${base}/.well-known/oauth-protected-resource`);
      expect(candidate.status).toBe(200);
      const candidateDoc = (await candidate.json()) as {
        resource: string;
        authorization_servers: string[];
        scopes_supported: string[];
      };
      expect(candidateDoc.resource).toBe("https://api.example/mcp");
      expect(candidateDoc.authorization_servers).toEqual(["https://app.example/api/auth"]);
      expect(candidateDoc.scopes_supported).toContain("profile:read");
      expect(candidateDoc.scopes_supported).not.toContain("posting:write");

      const org = await fetch(`${base}/.well-known/oauth-protected-resource/mcp/org`);
      expect(org.status).toBe(200);
      const orgDoc = (await org.json()) as typeof candidateDoc;
      expect(orgDoc.resource).toBe("https://api.example/mcp/org");
      expect(orgDoc.authorization_servers).toEqual(["https://app.example/api/org-auth"]);
      expect(orgDoc.scopes_supported).toContain("posting:write");
      expect(orgDoc.scopes_supported).not.toContain("scim:write");
      expect(orgDoc.scopes_supported).not.toContain("*");
    });
  });

  it("refuses cross-realm OAuth tokens BOTH ways with a uniform 401 carrying the entrance's own challenge (AC4)", async () => {
    const candidateToken = await mintOAuthToken(orgA.personId, "search:read");
    const { token: staffToken } = await mintStaffOAuthToken(orgA.id, "search:read");
    const body = { jsonrpc: "2.0", id: 1, method: "initialize", params: {} };
    await withDiscoveryEnv(async () => {
      // A candidate token at the STAFF entrance: the entrance consults only
      // the staff store, so the token misses by table membership — the same
      // null an unknown string gets (oracle-free), challenged with the ORG
      // document.
      const crossedCandidate = await post("/mcp/org", body, candidateToken);
      expect(crossedCandidate.status).toBe(401);
      expect(crossedCandidate.headers.get("www-authenticate")).toBe(
        `Bearer resource_metadata="https://api.example/.well-known/oauth-protected-resource/mcp/org"`,
      );
      expect(await crossedCandidate.json()).toEqual(unauthenticated());
      // And the staff token at the CANDIDATE entrance, symmetric.
      const crossedStaff = await post("/mcp", body, staffToken);
      expect(crossedStaff.status).toBe(401);
      expect(crossedStaff.headers.get("www-authenticate")).toBe(
        `Bearer resource_metadata="https://api.example/.well-known/oauth-protected-resource"`,
      );
      expect(await crossedStaff.json()).toEqual(unauthenticated());
    });
    // Each token still works at its OWN entrance — the refusal above was the
    // audience, not the token.
    const own = await post("/mcp", body, candidateToken);
    expect(own.status).not.toBe(401);
    const ownStaff = await post("/mcp/org", body, staffToken);
    expect(ownStaff.status).not.toBe(401);
  });

  it("realm census: a candidate token lists the candidate face on /mcp, a staff token the employer face on /mcp/org (AC5)", async () => {
    const candidateToken = await mintOAuthToken(orgA.personId, "search:read");
    const candidate = await mcpClient(candidateToken, "/mcp");
    try {
      const names = (await candidate.client.listTools()).tools.map((tool) => tool.name);
      expect(names.length).toBeGreaterThan(0);
      expect(names).toContain("search");
      expect(names).not.toContain("list_job_postings");
    } finally {
      await candidate.close();
    }
    const { token: staffToken } = await mintStaffOAuthToken(orgA.id, "posting:read");
    const staff = await mcpClient(staffToken, "/mcp/org");
    try {
      const names = (await staff.client.listTools()).tools.map((tool) => tool.name);
      expect(names.length).toBeGreaterThan(0);
      // The employer face (ADR-0171), chosen by the credential's realm — a
      // candidate-subject tool stays absent.
      expect(names).toContain("list_job_postings");
      expect(names).not.toContain("update_candidate_profile");
    } finally {
      await staff.close();
    }
  });

  it("an evaluator's staff token on /mcp/org is listed and greeted as that seat, a member's as the hiring team, and a listed-out tool still answers the seat refusal", async () => {
    const scopes = "evaluation:read evaluation:write material:write posting:read";
    const shownTo = async (token: string) => {
      const { client, close } = await mcpClient(token, "/mcp/org");
      try {
        const names = (await client.listTools()).tools.map((tool) => tool.name);
        const refused = await client.callTool({
          name: "list_job_postings",
          arguments: {},
        });
        return { instructions: client.getInstructions() ?? "", names, refused };
      } finally {
        await close();
      }
    };
    const evaluator = await shownTo(
      (await mintStaffOAuthToken(orgA.id, scopes, "evaluator")).token,
    );
    expect(evaluator.names).toContain("save_evaluation_request_item");
    expect(evaluator.names).not.toContain("list_job_postings");
    expect(evaluator.instructions).toContain("an evaluator on one hiring team");
    expect(evaluator.instructions).toContain("list_evaluation_requests");
    expect(evaluator.names).toContain("list_evaluation_requests");
    expect(evaluator.instructions).not.toContain("list_job_pipelines");
    // The listing narrowed; the registration did not.
    expect(toolErrorEnvelopeOf(evaluator.refused as never)?.error).toMatchObject({
      code: "forbidden",
      reason: "seat_restricted",
    });
    const member = await shownTo((await mintStaffOAuthToken(orgA.id, scopes, "member")).token);
    expect(member.names).toContain("list_job_postings");
    expect(member.instructions).toContain("list_job_pipelines");
    expect(member.refused.isError).not.toBe(true);
  });

  it("a Bearer key (`mw_sk_*`) resolves at BOTH entrances to the SAME employer face (AC6)", async () => {
    const atMcp = await mcpClient(orgA.secret, "/mcp");
    const atOrg = await mcpClient(orgA.secret, "/mcp/org");
    try {
      const mcpNames = (await atMcp.client.listTools()).tools.map((tool) => tool.name).sort();
      const orgNames = (await atOrg.client.listTools()).tools.map((tool) => tool.name).sort();
      expect(mcpNames.length).toBeGreaterThan(0);
      expect(mcpNames).toContain("list_job_postings");
      // The entrance never picks the face: one credential, one tool surface.
      expect(orgNames).toEqual(mcpNames);
    } finally {
      await atMcp.close();
      await atOrg.close();
    }
  });

  it("signals successful initialization and the selected read on each bound connection", async () => {
    const hook = oneAfterCommitHook<McpActivity>();
    const prepared = new Set<object>();
    const unavailable = async () => {
      throw new Error("subscriber failed");
    };
    await bootWithKeys((registry) =>
      registry.register(mcpActivitySlot, [
        { id: "unavailable", prepare: unavailable, run: unavailable },
        {
          ...hook,
          prepare: async ({ operation }) => {
            prepared.add(operation);
            return new Promise<void>(() => {});
          },
        },
      ]),
    );
    const candidate = await mintOAuthToken(orgA.personId, "profile:read");
    const staff = await mintStaffOAuthToken(orgA.id, "posting:read");
    const bad = { jsonrpc: "2.0", id: 1, method: "initialize", params: {} };
    await post("/mcp", bad, candidate);
    const expired = await mintOAuthToken(orgB.personId, "profile:read", { expiresInMs: -1000 });
    await expect(mcpClient(expired)).rejects.toThrow();
    expect(hook.calls).toEqual([]);
    for (const connection of [
      {
        path: "/mcp",
        secret: candidate,
        name: "get_candidate_profile",
        arguments: { personId: orgA.personId },
      },
      {
        path: "/mcp/org",
        secret: staff.token,
        name: "get_job_posting",
        arguments: { jobId: orgA.jobId },
      },
    ] as const) {
      for (let i = 0; i < 2; i++) {
        const { client, close } = await mcpClient(connection.secret, connection.path, i === 1);
        try {
          await client.listTools();
          expect(
            (await client.callTool({ name: connection.name, arguments: connection.arguments }))
              .isError,
          ).toBeFalsy();
        } finally {
          await close();
        }
      }
    }
    expect(hook.calls.map((c) => c.event)).toEqual(Array(4).fill(["initialized", "read"]).flat());
    const identities = hook.calls.map((c) =>
      [c.personId, c.realm, c.realm === "staff" ? c.membershipId : c.accountId, c.event].join("/"),
    );
    expect(new Set(identities).size).toBe(4);
    expect(hook.calls.map((c) => c.gpc)).toEqual([
      false,
      false,
      true,
      true,
      false,
      false,
      true,
      true,
    ]);
    expect(new Set(hook.calls.map((c) => c.operation)).size).toBe(8);
    expect(hook.calls.every((c) => prepared.has(c.operation))).toBe(true);
    const restricted = await mintStaffOAuthToken(orgA.id, "search:read");
    const denial = await post(
      "/mcp/org",
      {
        jsonrpc: "2.0",
        id: 2,
        method: "tools/call",
        params: { name: "get_job_posting", arguments: { jobId: orgA.jobId } },
      },
      restricted.token,
    );
    expect(denial.status).toBe(403);
    expect(hook.calls).toHaveLength(8);

    async function batch(messages: unknown[]) {
      const result = await fetch(`${base}/mcp`, {
        method: "POST",
        headers: {
          authorization: `Bearer ${candidate}`,
          accept: "application/json, text/event-stream",
          "content-type": "application/json",
        },
        body: JSON.stringify(messages),
      });
      expect(result.status).toBe(200);
      await result.text();
    }
    await batch([
      {
        jsonrpc: "2.0",
        id: 1,
        method: "initialize",
        params: {
          protocolVersion: "2025-06-18",
          capabilities: {},
          clientInfo: { name: "int-test-client", version: "0.0.0" },
        },
      },
    ]);
    await batch(
      [2, 3].map((id) => ({
        jsonrpc: "2.0",
        id,
        method: "tools/call",
        params: { name: "get_candidate_profile", arguments: { personId: orgA.personId } },
      })),
    );
    expect(hook.calls.slice(8).map((c) => c.event)).toEqual(["initialized", "read", "read"]);
    expect(new Set(hook.calls.map((c) => c.operation)).size).toBe(11);
  });

  it("staff OAuth tools/call on /mcp/org: organization-scoped success in scope, and a cross-persona refusal (AC7)", async () => {
    const { token, personId } = await mintStaffOAuthToken(orgA.id, "posting:read search:read");
    const { client, close } = await mcpClient(token, "/mcp/org");
    try {
      // In scope, organization-scoped: BOTH organizations hold an identical
      // posting, so getting exactly orgA's back is the organization filter
      // working — a doubled result here is a missing scope.
      const listed = await client.callTool({ name: "list_job_postings", arguments: {} });
      expect(listed.isError).toBeFalsy();
      const { postings } = z
        .object({ postings: z.array(z.looseObject({ jobId: z.string() })) })
        .parse(listed.structuredContent);
      expect(postings.map((posting) => posting.jobId)).toEqual([orgA.jobId]);
      // Persona binding: the token acts AS its staff member (`ifBound`), so
      // naming anyone else on a subject-bearing tool is refused.
      const foreign = await client.callTool({
        name: "match",
        arguments: { personId: orgA.personId },
      });
      expect(foreign.isError).toBe(true);
      expect(toolErrorEnvelopeOf(foreign)).toMatchObject({
        error: { code: "forbidden", reason: "persona_mismatch" },
      });
      expect(personId).not.toBe(orgA.personId);
    } finally {
      await close();
    }
  });
});

describe("the edition's Bearer key slot at every entrance", () => {
  const malformedServers: Server[] = [];

  afterEach(async () => {
    for (const server of malformedServers.splice(0)) {
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
    resetEditionState();
    await loadEdition({ env: {} });
  });

  it("a key the slot answers for enters both MCP resources, and the slot was asked exactly that secret", async () => {
    const { client, close } = await mcpClient(orgA.secret, "/mcp/org");
    try {
      expect((await client.listTools()).tools.length).toBeGreaterThan(0);
    } finally {
      await close();
    }
    expect(keyExtension.calls.map((call) => call.secret)).toContain(orgA.secret);
    for (const call of keyExtension.calls) expect(Object.keys(call)).toEqual(["secret"]);
  });

  it("community (no module): the same secret is 401 at /mcp and /mcp/org, while a candidate's OAuth access token still enters", async () => {
    resetEditionState();
    await loadEdition({ env: {} });
    for (const path of ["/mcp", "/mcp/org"]) {
      const body = { jsonrpc: "2.0", id: 1, method: "initialize", params: {} };
      const res = await post(path, body, orgA.secret);
      expect(res.status, path).toBe(401);
      expect(res.headers.get("www-authenticate"), path).toBe("Bearer");
    }
    const token = await mintOAuthToken(orgA.personId, "search:read");
    const { client, close } = await mcpClient(token, "/mcp");
    try {
      expect((await client.listTools()).tools.map((tool) => tool.name)).toContain("search");
    } finally {
      await close();
    }
  });

  it.each([
    ["undefined", undefined],
    ["scopes that is not an array", { ...issuedKeys.values().next().value, scopes: "x" }],
  ])(
    "an answer that is %s is 503 auth unavailable at /mcp and a bundle route — never a caller, never silence",
    async (_, answer) => {
      // The store's answer is the same wrong shape for every secret; the
      // bundle route is composed when the app is, so this one gets its own.
      const bundleRoute = {
        ...oneHttpRoute(),
        access: { kind: "bearer", scope: "search:read", oauthStores: "both" },
      } as unknown as HttpRouteContribution;
      await loadInlineEdition((registry: EditionRegistry) => {
        registry.register(editionMetadataSlot, METADATA);
        registry.register(bearerKeyExtensionSlot, {
          resolve: async () => ({ ...answer, scopes: "x" }),
        } as unknown as BearerKeyExtension);
        registry.register(httpRouteBundleSlot, [bundleRoute]);
      });
      const { server, base: own } = await listenForTests(
        createApp({
          rateLimiter: createMemoryRateLimiter({ requests: 100_000, window: "60 s" }),
        }),
      );
      malformedServers.push(server);
      for (const [path, body] of [
        ["/mcp", { jsonrpc: "2.0", id: 1, method: "initialize", params: {} }],
        ["/test-ee-route", {}],
      ] as const) {
        const res = await fetch(`${own}${path}`, {
          method: "POST",
          headers: { "content-type": "application/json", authorization: `Bearer ${orgA.secret}` },
          body: JSON.stringify(body),
        });
        expect(res.status, path).toBe(503);
        // The entrance adds its sentence; the bundle route answers the envelope alone.
        const unavailable = { code: "unavailable", reason: "auth_unavailable" } as const;
        expect(await res.json(), path).toEqual(
          path === "/mcp" ? spoken(unavailable) : { error: unavailable },
        );
      }
    },
  );
});

/**
 * The seat check at a bundle's bearer route (ADR-0105): the entrance an EE
 * module's REST mirrors are served from asks the roster about the person an
 * employer credential is bound to, the way a tool call does, and no bundle
 * route opens to the evaluator seat.
 */
describe("a bundle's bearer route asks the seat of the person the credential is bound to", () => {
  let own: { server: Server; base: string } | undefined;

  afterEach(async () => {
    const server = own?.server;
    own = undefined;
    if (server !== undefined) await new Promise<void>((resolve) => server.close(() => resolve()));
    resetEditionState();
    await loadEdition({ env: {} });
  });

  it("a member's token and key, a candidate's token and an unbound key reach the handler; an evaluator's and a removed person's are 403 before it, whichever kind of credential carries them", async () => {
    const route = oneHttpRoute();
    await bootWithKeys((registry) => {
      registry.register(httpRouteBundleSlot, [
        {
          ...route,
          access: { kind: "bearer", scope: "search:read", oauthStores: "both" },
        } as unknown as HttpRouteContribution,
      ]);
    });
    own = await listenForTests(
      createApp({ rateLimiter: createMemoryRateLimiter({ requests: 100_000, window: "60 s" }) }),
    );
    const ask = async (secret: string) => {
      const res = await fetch(`${own?.base}/test-ee-route`, {
        method: "POST",
        headers: { "content-type": "application/json", authorization: `Bearer ${secret}` },
        body: "{}",
      });
      return {
        status: res.status,
        challenge: res.headers.get("www-authenticate"),
        body: await res.json(),
      };
    };
    const keyBoundTo = (staff: { personId: string; personToken: string }) =>
      issueKey({
        organizationId: orgA.id,
        subjectToken: staff.personToken,
        scopes: ["search:read"],
        personId: staff.personId,
      }).secret;
    const member = await mintStaffOAuthToken(orgA.id, "search:read");
    const evaluator = await mintStaffOAuthToken(orgA.id, "search:read", "evaluator");
    const removed = await mintStaffOAuthToken(orgA.id, "search:read", null);
    // On the roster of organization B only: a key of organization A bound to them.
    const elsewhere = await mintStaffOAuthToken(orgB.id, "search:read");

    const through = { status: 200, challenge: null, body: { ok: true } };
    expect(await ask(member.token)).toEqual(through);
    expect(await ask(keyBoundTo(member))).toEqual(through);
    expect(await ask(await mintOAuthToken(orgA.personId, "search:read"))).toEqual(through);
    expect(await ask(orgA.secret)).toEqual(through);
    expect(route.calls).toHaveLength(4);

    const refused = (reason: string) => ({
      status: 403,
      challenge: null,
      body: {
        error: { code: "forbidden", reason, details: { requiredScope: "search:read" } },
      },
    });
    expect(await ask(evaluator.token)).toEqual(refused("seat_restricted"));
    expect(await ask(keyBoundTo(evaluator))).toEqual(refused("seat_restricted"));
    expect(await ask(removed.token)).toEqual(refused("subject_not_member"));
    expect(await ask(keyBoundTo(removed))).toEqual(refused("subject_not_member"));
    expect(await ask(keyBoundTo(elsewhere))).toEqual(refused("subject_not_member"));
    expect(route.calls).toHaveLength(4);
  });
});

describe("MCP step-up challenge on a scope-short tools/call", () => {
  /** Run `fn` with the discovery env pair set, restoring the dark default. */
  async function withDiscoveryEnv(fn: () => Promise<void>) {
    process.env.MW_PUBLIC_BACKEND_URL = "https://api.example";
    process.env.MW_PUBLIC_WEB_URL = "https://app.example";
    try {
      await fn();
    } finally {
      delete process.env.MW_PUBLIC_BACKEND_URL;
      delete process.env.MW_PUBLIC_WEB_URL;
    }
  }

  /** One raw JSON-RPC POST the way the SDK's transport sends it (both Accept types). */
  async function postMcp(path: "/mcp" | "/mcp/org", body: unknown, secret: string) {
    return await fetch(`${base}${path}`, {
      method: "POST",
      headers: {
        authorization: `Bearer ${secret}`,
        "content-type": "application/json",
        accept: "application/json, text/event-stream",
      },
      body: JSON.stringify(body),
    });
  }

  /** The SSE events of a 200 answer, parsed. */
  async function eventsOf(res: Response): Promise<Record<string, unknown>[]> {
    expect(res.status).toBe(200);
    return (await res.text())
      .split("\n")
      .filter((line) => line.startsWith("data: "))
      .map((line) => JSON.parse(line.slice("data: ".length)) as Record<string, unknown>);
  }

  const call = (id: number, name: string, args: Record<string, unknown> = {}) => ({
    jsonrpc: "2.0",
    id,
    method: "tools/call",
    params: { name, arguments: args },
  });
  const FORBIDDEN = (requiredScope: string) =>
    spoken({ code: "forbidden", reason: "insufficient_scope", details: { requiredScope } });

  it("AC5: a candidate token holding intent:read calling search on /mcp is 403 with the step-up challenge and the envelope; discovery lit, the challenge ends in the candidate pointer", async () => {
    const token = await mintOAuthToken(orgA.personId, "intent:read");
    const dark = await postMcp("/mcp", call(1, "search", { query: SUMMARY }), token);
    expect(dark.status).toBe(403);
    expect(dark.headers.get("www-authenticate")).toBe(
      'Bearer error="insufficient_scope", scope="intent:read search:read"',
    );
    expect(await dark.json()).toEqual(FORBIDDEN("search:read"));
    await withDiscoveryEnv(async () => {
      const lit = await postMcp("/mcp", call(1, "search", { query: SUMMARY }), token);
      expect(lit.status).toBe(403);
      expect(lit.headers.get("www-authenticate")).toBe(
        'Bearer error="insufficient_scope", scope="intent:read search:read", ' +
          'resource_metadata="https://api.example/.well-known/oauth-protected-resource"',
      );
    });
  });

  it("AC5: a staff token on /mcp/org is answered the same way for an employer tool, with the ORG pointer when lit", async () => {
    const { token } = await mintStaffOAuthToken(orgA.id, "posting:read");
    const dark = await postMcp("/mcp/org", call(1, "get_job_brief", { jobId: orgA.jobId }), token);
    expect(dark.status).toBe(403);
    expect(dark.headers.get("www-authenticate")).toBe(
      'Bearer error="insufficient_scope", scope="posting:read brief:read"',
    );
    expect(await dark.json()).toEqual(FORBIDDEN("brief:read"));
    await withDiscoveryEnv(async () => {
      const lit = await postMcp("/mcp/org", call(1, "get_job_brief", { jobId: orgA.jobId }), token);
      expect(lit.status).toBe(403);
      expect(lit.headers.get("www-authenticate")).toBe(
        'Bearer error="insufficient_scope", scope="posting:read brief:read", ' +
          'resource_metadata="https://api.example/.well-known/oauth-protected-resource/mcp/org"',
      );
    });
  });

  it("AC6: the SDK client's step-up flow asks once per refused call for the challenged scope, and does not loop", async () => {
    const token = await mintOAuthToken(orgA.personId, "intent:read");
    const authorizations: string[] = [];
    // The smallest `OAuthClientProvider` that reaches the authorization step:
    // a pre-registered client, the access token in hand, no refresh token.
    const provider = {
      redirectUrl: "https://client.example/callback",
      clientMetadata: { redirect_uris: ["https://client.example/callback"] },
      clientInformation: () => ({ client_id: "step-up-client" }),
      tokens: () => ({ access_token: token, token_type: "bearer" }),
      saveTokens: () => {},
      redirectToAuthorization: (url: URL) => {
        authorizations.push(url.searchParams.get("scope") ?? "");
      },
      saveCodeVerifier: () => {},
      codeVerifier: () => "unused",
    };
    const transport = new StreamableHTTPClientTransport(new URL(`${base}/mcp`), {
      authProvider: provider,
    });
    const client = new Client({ name: "int-step-up-client", version: "0.0.0" });
    await client.connect(transport);
    try {
      // First refusal: the transport re-runs auth() with the challenged scope
      // and the provider is sent to authorize for granted ∪ required.
      await expect(
        client.callTool({ name: "search", arguments: { query: SUMMARY } }),
      ).rejects.toThrow(/Unauthorized/);
      expect(authorizations).toEqual(["intent:read search:read"]);
      // Second, identical refusal: one more attempt with the same scope. The
      // call ends there, and the scope it asks for does not grow.
      await expect(
        client.callTool({ name: "search", arguments: { query: SUMMARY } }),
      ).rejects.toThrow(/Unauthorized/);
      expect(authorizations).toEqual(["intent:read search:read", "intent:read search:read"]);
    } finally {
      await client.close();
    }
  });

  it("AC7: an unknown name, the other realm's name, tools/list, initialize and an in-scope call pass through unchanged; a mixed batch is one 403 with the union", async () => {
    const shortToken = await mintOAuthToken(orgA.personId, "intent:read notification:read");
    const fullToken = await mintOAuthToken(orgB.personId, "intent:read search:read");
    // A name nobody serves, and the employer face's `list_job_postings`, are
    // NOT a 403 under the scope-short credential: the SDK's own answer, the
    // same as under a credential that could call anything (no oracle).
    for (const name of ["never-existed-tool", "list_job_postings"]) {
      const short = await eventsOf(await postMcp("/mcp", call(1, name), shortToken));
      const full = await eventsOf(await postMcp("/mcp", call(1, name), fullToken));
      expect(short).toEqual(full);
      expect(short).toHaveLength(1);
      // Not vacuous: it is an answer about the call, not a silent 200.
      expect(JSON.stringify(short[0])).toContain(name);
    }
    // Other methods are untouched.
    const listed = await eventsOf(
      await postMcp(
        "/mcp",
        { jsonrpc: "2.0", id: 2, method: "tools/list", params: {} },
        shortToken,
      ),
    );
    expect(listed[0]).toMatchObject({ id: 2, result: { tools: expect.any(Array) } });
    const initialized = await postMcp(
      "/mcp",
      {
        jsonrpc: "2.0",
        id: 3,
        method: "initialize",
        params: {
          protocolVersion: "2025-06-18",
          capabilities: {},
          clientInfo: { name: "int-test-client", version: "0.0.0" },
        },
      },
      shortToken,
    );
    expect(initialized.status).toBe(200);
    // A call whose scope is held reaches the tool.
    const held = await eventsOf(
      await postMcp("/mcp", call(4, "search", { query: SUMMARY }), fullToken),
    );
    expect(held[0]).toMatchObject({ id: 4 });
    expect((held[0] as { result?: { isError?: boolean } }).result?.isError).toBeFalsy();
    // A batch with one in-scope and one scope-short call: one 403, the scope
    // the union, and nothing of the batch dispatched.
    const batch = await postMcp(
      "/mcp",
      [call(5, "list_notification_deliveries"), call(6, "search", { query: SUMMARY })],
      shortToken,
    );
    expect(batch.status).toBe(403);
    expect(batch.headers.get("www-authenticate")).toBe(
      'Bearer error="insufficient_scope", scope="intent:read notification:read search:read"',
    );
    expect(await batch.json()).toEqual(FORBIDDEN("search:read"));
    // A batch short of TWO scopes challenges once with both, in order.
    const twice = await postMcp(
      "/mcp",
      [call(7, "search", { query: SUMMARY }), call(8, "get_candidate_profile")],
      shortToken,
    );
    expect(twice.status).toBe(403);
    expect(twice.headers.get("www-authenticate")).toBe(
      'Bearer error="insufficient_scope", scope="intent:read notification:read search:read profile:read"',
    );
    expect(await twice.json()).toEqual(FORBIDDEN("search:read profile:read"));
  });
});

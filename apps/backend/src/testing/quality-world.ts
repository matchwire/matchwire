import { JOB_POSTING_VERSION, CANDIDATE_PROFILE_VERSION } from "@matchwire/schema";
import { randomUUID } from "node:crypto";
import type { Server } from "node:http";
import {
  candidateAuthOauthAccessTokens,
  candidateAuthOauthClients,
  candidateAuthAccounts,
  candidateAuthUsers,
  closeDb,
  interests,
  jobs,
  matchOutcomes,
  organizations,
  orgMemberships,
  persons,
  staffAuthOauthAccessTokens,
  staffAuthOauthClients,
  staffAuthAccounts,
  staffAuthUsers,
  hashOAuthToken,
} from "@matchwire/db";
import { createTestDb, first, type TestDb } from "@matchwire/db/testing";
import { Client, StreamableHTTPClientTransport } from "@modelcontextprotocol/client";
import { z } from "zod";
import { listenForTests } from "./listen-for-tests";
import { cleanupCause, failureReason } from "./quality-resources";
import { PLAN, QualityJourneyBudgetError } from "./quality-fixed-record";
import {
  type Observation,
  type QualityDriver,
  type QualityStep,
  refusalEnvelope,
  replayTrace,
} from "./quality-trace";
import { qualityValidator } from "./quality-validator";

let active = false;
const disabled = [
  "OPENAI_API_KEY",
  "ANTHROPIC_API_KEY",
  "SENTRY_DSN",
  "REDIS_URL",
  "MW_SMTP_URL",
  "RESEND_API_KEY",
  "TWILIO_ACCOUNT_SID",
  "TWILIO_AUTH_TOKEN",
  "MW_VAPID_PRIVATE_KEY",
  "LANGFUSE_SECRET_KEY",
];
const pins: Record<string, string> = {
  NODE_ENV: "test",
  OPENAI_BASE_URL: "http://127.0.0.1:1",
  ANTHROPIC_BASE_URL: "http://127.0.0.1:1",
};
const privateState = z.object({
  state: z.object({
    mutual: z.literal(false),
    personToJob: z.object({
      weak: z.object({ kind: z.literal("saved") }),
      strong: z.undefined().optional(),
    }),
  }),
});
const ownSaves = z.object({
  interests: z
    .array(
      z.object({
        jobId: z.string(),
        mine: z.object({ weak: z.literal("saved") }),
        mutual: z.literal(false),
      }),
    )
    .length(1),
});
// When a tool reads candidate data, the registry marks the other party's
// text with field paths and one sentence. The mark never contains a row.
// Replays of older versions must also accept responses without the mark.
const hidden = z.strictObject({
  otherPartyText: z.strictObject({ fields: z.array(z.string()), rule: z.string() }).optional(),
  interests: z.array(z.never()).length(0),
  nextCursor: z.null(),
});
const hiddenEnvelope = z.strictObject({
  isError: z.literal(false).optional(),
  structuredContent: hidden,
  content: z.tuple([z.strictObject({ type: z.literal("text"), text: z.string() })]),
});
function hiddenOnBothSurfaces(observation: Observation) {
  const parsed = hiddenEnvelope.safeParse(observation);
  if (!parsed.success) return false;
  try {
    return hidden.safeParse(JSON.parse(parsed.data.content[0].text)).success;
  } catch {
    return false;
  }
}
const draftPosting = z.object({
  title: z.literal("Quality draft"),
  description: z.literal("Quality draft"),
  hiringOrganization: z.object({ name: z.literal("Quality company") }),
});
const draft = z.object({
  jobId: z.uuid(),
  posting: draftPosting,
  publishedAt: z.null(),
});
const refused = z.object({
  error: z.object({ code: z.literal("forbidden"), reason: z.literal("persona_mismatch") }),
});

/** Owns only a newly cloned database; caller-supplied database cleanup is impossible. */
export async function createQualityWorld(
  options: { afterSeed?: () => Promise<void>; browserJourney?: { passwordHash: string } } = {},
) {
  if (active) throw new Error("quality world already active in this process");
  active = true;
  const saved = new Map(
    [...disabled, ...Object.keys(pins), "DATABASE_URL"].map((key) => [key, process.env[key]]),
  );
  const originalFetch = globalThis.fetch;
  const clients = new Map<string, Client>();
  let database: TestDb | undefined,
    server: Server | undefined,
    base = "",
    closed = false,
    outboundAttemptCount = 0;
  const refs = new Map<string, unknown>();
  let journeyCallCount = 0;
  async function close() {
    if (closed) return;
    closed = true;
    // Settle every acquired resource even when an earlier close rejects, and keep what each said.
    const failures: { name: string; reason: string }[] = [];
    const settle = async (name: string, release: Promise<unknown>) => {
      try {
        await release;
      } catch (error) {
        failures.push({ name, reason: failureReason(error) });
      }
    };
    await Promise.all([...clients.values()].map((client) => settle("client", client.close())));
    if (server) {
      const ownedServer = server;
      await settle(
        "server",
        new Promise<void>((resolve, reject) => {
          ownedServer.close((error) => (error ? reject(error) : resolve()));
          ownedServer.closeAllConnections();
        }),
      );
    }
    await settle("pool", closeDb());
    if (database) await settle("database", database.drop());
    globalThis.fetch = originalFetch;
    for (const [key, value] of saved) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
    active = false;
    if (failures.length > 0)
      throw new Error("quality world cleanup failed", { cause: cleanupCause(failures) });
  }
  try {
    database = await createTestDb();
    const t = database;
    for (const key of disabled) delete process.env[key];
    Object.assign(process.env, pins, { DATABASE_URL: t.url });
    globalThis.fetch = async (input, init) => {
      const url = new URL(input instanceof Request ? input.url : String(input));
      const isExternalRequest =
        !base || url.origin !== base || !["/mcp", "/mcp/org"].includes(url.pathname);
      if (isExternalRequest) {
        outboundAttemptCount++;
        throw new Error("quality world external request blocked");
      }
      return originalFetch(input, init);
    };
    const org = first(
      await t.db
        .insert(organizations)
        .values({
          name: "Quality company",
          ...(options.browserJourney ? { requireStaffTwoFactor: false } : {}),
        })
        .returning(),
    );
    const otherOrg = first(
      await t.db.insert(organizations).values({ name: "Quality other company" }).returning(),
    );
    async function person(name: string) {
      return first(
        await t.db
          .insert(persons)
          .values({
            name,
            ...(options.browserJourney ? { onboardedAt: new Date() } : {}),
            // Match-ready (structured material, a desired location and an
            // intention): the engine's eligibility predicate admits the
            // person, so the employer's proposal (`propose_jobs`) lands instead of refusing
            // with cannot_propose.
            resume: {
              schemaVersion: CANDIDATE_PROFILE_VERSION,
              basics: { name },
              work: [{ name: "Quality Works", position: "Engineer", provenance: "provided" }],
              desiredLocations: ["JP-13"],
              mobility: "open_to_move",
              openToWork: true,
            },
          })
          .returning(),
      );
    }
    const candidate = await person("Quality candidate"),
      outsider = await person("Quality outsider"),
      employer = await person("Quality employer");
    await t.db.insert(orgMemberships).values([
      {
        organizationId: org.id,
        personId: employer.id,
        role: "admin",
        ...(options.browserJourney ? { onboardedAt: new Date() } : {}),
      },
      { organizationId: otherOrg.id, personId: outsider.id, role: "admin" },
    ]);
    const job = first(
      await t.db
        .insert(jobs)
        .values({
          organizationId: org.id,
          title: "Quality fixture",
          posting: {
            schemaVersion: JOB_POSTING_VERSION,
            title: "Quality fixture",
            description: "Quality fixture",
            hiringOrganization: { name: "Quality company" },
          },
          publishedAt: new Date(),
        })
        .returning(),
    );
    refs.set("candidate", candidate.id);
    refs.set("outsider", outsider.id);
    refs.set("job", job.id);
    async function token(staff: boolean, readOnly = false) {
      const personId = staff ? employer.id : candidate.id;
      const user = first(
        await t.db
          .insert(staff ? staffAuthUsers : candidateAuthUsers)
          .values({
            personId,
            name: "Quality principal",
            email: options.browserJourney
              ? `quality-${readOnly ? "reader" : staff ? "employer" : "candidate"}@example.invalid`
              : `${personId}@example.invalid`,
            ...(options.browserJourney ? { emailVerified: true } : {}),
            ...(staff ? { organizationId: org.id } : {}),
          })
          .returning(),
      );
      if (options.browserJourney && !readOnly) {
        await t.db.insert(staff ? staffAuthAccounts : candidateAuthAccounts).values({
          userId: user.id,
          accountId: user.id,
          providerId: "credential",
          password: options.browserJourney.passwordHash,
        });
      }
      const clientId = randomUUID();
      await t.db.insert(staff ? staffAuthOauthClients : candidateAuthOauthClients).values({
        clientId,
        name: "Quality MCP",
        redirectUris: ["https://example.invalid/callback"],
      });
      const accessToken = randomUUID();
      await t.db
        .insert(staff ? staffAuthOauthAccessTokens : candidateAuthOauthAccessTokens)
        .values({
          token: hashOAuthToken(accessToken),
          expiresAt: new Date(Date.now() + 3_600_000),
          clientId,
          userId: user.id,
          scopes: (readOnly
            ? "intent:read"
            : options.browserJourney
              ? "intent:read intent:write posting:read posting:write conversation:read conversation:write thread:read thread:write pipeline:read pipeline:write"
              : "intent:read intent:write posting:read posting:write"
          ).split(" "),
        });
      return accessToken;
    }
    const secrets: Record<string, string> = {
      candidate: await token(false),
      employer: await token(true),
    };
    if (options.browserJourney) secrets.reader = await token(false, true);
    await options.afterSeed?.();
    await import("./edition-setup");
    const { createApp } = await import("../app");
    ({ server, base } = await listenForTests(createApp()));
    for (const actor of Object.keys(secrets)) {
      const client = new Client(
        { name: "quality-world", version: "1" },
        { jsonSchemaValidator: qualityValidator },
      );
      clients.set(actor, client);
      await client.connect(
        new StreamableHTTPClientTransport(
          new URL(`${base}${actor === "employer" ? "/mcp/org" : "/mcp"}`),
          { requestInit: { headers: { authorization: `Bearer ${secrets[actor]}` } } },
        ),
      );
    }
    const driver: QualityDriver = {
      refs,
      async call(step, args, timeoutMs) {
        if (closed) throw new Error("quality world closed");
        const client = clients.get(step.actor);
        if (!client) throw new Error("unknown actor");
        return (await client.callTool(
          { name: step.tool, arguments: args },
          {
            timeout: Math.max(1, Math.ceil(timeoutMs)),
            resetTimeoutOnProgress: false,
          },
        )) as Observation;
      },
      async check(step: QualityStep, observation: Observation, args: Record<string, unknown>) {
        const content = observation.structuredContent;
        // Bind oracle to the operation, not just an output shape bearing its name.
        const seats = {
          "private-save": ["candidate", "annotate_interest"],
          "own-saves": ["candidate", "list_person_interests"],
          "hidden-save": ["employer", "list_job_interests"],
          "draft-created": ["employer", "create_job_posting"],
          "draft-owned": ["employer", "get_job_posting"],
          "subject-denied": ["candidate", "list_person_interests"],
        };
        const seat = seats[step.contract];
        if (seat[0] !== step.actor || seat[1] !== step.tool || outboundAttemptCount !== 0)
          return false;
        const rows = await t.db.select().from(interests);
        const savedRow = rows.some(
          (row) =>
            row.personToken === candidate.subjectToken &&
            row.actorToken === candidate.subjectToken &&
            row.jobId === job.id &&
            row.kind === "saved",
        );
        switch (step.contract) {
          case "private-save":
            return (
              args.actorPersonId === candidate.id &&
              args.jobId === job.id &&
              args.kind === "saved" &&
              privateState.safeParse(content).success &&
              savedRow &&
              (await t.db.select().from(matchOutcomes)).length === 0
            );
          case "own-saves": {
            const parsed = ownSaves.safeParse(content);
            return (
              args.personId === candidate.id &&
              parsed.success &&
              parsed.data.interests[0]?.jobId === job.id &&
              savedRow
            );
          }
          case "hidden-save":
            return args.jobId === job.id && hiddenOnBothSurfaces(observation) && savedRow;
          case "subject-denied":
            return (
              args.personId === outsider.id &&
              refused.safeParse(refusalEnvelope(observation)).success
            );
          case "draft-created":
          case "draft-owned": {
            const id = content?.jobId;
            const created = (await t.db.select().from(jobs)).find((row) => row.id === id);
            return (
              !!created &&
              created.organizationId === org.id &&
              created.title === "Quality draft" &&
              draftPosting.safeParse(created.posting).success &&
              created.publishedAt === null &&
              (step.contract === "draft-created"
                ? content?.version === 1
                : draft.safeParse(content).success && id === args.jobId)
            );
          }
        }
      },
    };
    return {
      // Test-only, in-memory seam. Never serialize this object into artifacts.
      journey: options.browserJourney
        ? {
            database: t,
            candidate,
            outsider,
            employer,
            org,
            job,
            async call(
              actor: "candidate" | "employer" | "reader",
              name: string,
              args: Record<string, unknown>,
            ) {
              if (journeyCallCount >= PLAN.maxToolCalls) throw new QualityJourneyBudgetError();
              journeyCallCount++;
              const client = clients.get(actor);
              if (!client || closed) throw new Error("quality world closed");
              return (await client.callTool(
                { name, arguments: args },
                {
                  timeout: 10_000,
                },
              )) as Observation;
            },
            /**
             * One raw `tools/call` POST at the HTTP seam, for the answer the
             * SDK client cannot hand back as a result: the step-up challenge — a scope-short call is `403` with `WWW-Authenticate`
             * before any MCP server is built, which the client transport
             * surfaces as a thrown error without the header. Counted as a
             * tool call under the plan's budget like every other call.
             */
            async challenge(
              actor: "candidate" | "employer" | "reader",
              name: string,
              args: Record<string, unknown>,
            ): Promise<{ status: number; wwwAuthenticate: string | null; body: unknown }> {
              if (journeyCallCount >= PLAN.maxToolCalls) throw new QualityJourneyBudgetError();
              journeyCallCount++;
              const secret = secrets[actor];
              if (secret === undefined || closed) throw new Error("quality world closed");
              const response = await fetch(`${base}${actor === "employer" ? "/mcp/org" : "/mcp"}`, {
                method: "POST",
                headers: {
                  authorization: `Bearer ${secret}`,
                  "content-type": "application/json",
                  accept: "application/json, text/event-stream",
                },
                body: JSON.stringify({
                  jsonrpc: "2.0",
                  id: journeyCallCount,
                  method: "tools/call",
                  params: { name, arguments: args },
                }),
                signal: AbortSignal.timeout(10_000),
              });
              return {
                status: response.status,
                wwwAuthenticate: response.headers.get("www-authenticate"),
                body: await response.json().catch(() => undefined),
              };
            },
          }
        : undefined,
      driver,
      close,
      disconnect: async (actor: QualityStep["actor"]) => clients.get(actor)?.close(),
      replay: (trace: unknown, limits: Parameters<typeof replayTrace>[2]) =>
        replayTrace(trace, driver, limits),
      diagnostics: () => ({
        closed,
        outboundAttempts: outboundAttemptCount,
        connectedActors: closed ? 0 : clients.size,
      }),
    };
  } catch {
    await close();
    throw new Error("quality world initialization failed");
  }
}

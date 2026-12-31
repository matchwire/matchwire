import { hashOAuthToken } from "@matchwire/db";
import {
  WORLD_VARIANT_VERSIONS,
  type QualityStage,
  type WorldFixtureVersion,
} from "@matchwire/evals/quality-purposes";
import { createTestDb, type TestDb } from "@matchwire/db/testing";
import {
  type CallToolResult,
  Client,
  type ListToolsResult,
  ProtocolError,
  ProtocolErrorCode,
  StreamableHTTPClientTransport,
} from "@modelcontextprotocol/client";
import { QualityCleanupFailure, QualityResources, cleanupCause } from "./quality-resources";
import { scopeRefusalObserver } from "./quality-scope-refusal";
import { startQualityBackend, stopQualityProcess } from "./quality-process";
import { startQualityDeliveryWorker } from "./quality-delivery-process";
import { DELIVERY_TASKS } from "./quality-delivery-tasks";
import {
  DELIVERY_UNREACHED,
  SEED_PLAN,
  ownsDelivery,
  seededUntested,
  type SeedStep,
} from "./quality-seed-plan";
import { startMailSink, startWebhookSink } from "./quality-delivery-sinks";
import {
  DELIVERY_WEBHOOK_URL,
  seedPartyFixture,
  SLOT_OFFSETS_MS,
  type ConnectionId,
  type WorldVariant,
} from "./quality-fixture";
import { qualityValidator } from "./quality-validator";

const MCP_REQUEST_TIMEOUT_MS = 10_000;
/** How far past the interview's end the verdict is sent, so the backend's clock agrees. */
const VERDICT_MARGIN_MS = 50;

type InitializationStage = "database" | "fixture" | "process" | "connection";
/**
 * The stage a failed initialization was in; `seed` is the variant's HTTP seeding and
 * `delivery` is a delivery world's own sinks, worker and first delivery.
 */
type FailureStage = InitializationStage | "seed" | "delivery";
/** Test-only faults of a delivery world, each named by what it takes away. */
export type DeliveryFault = "worker" | "mail-sink" | "worker-stop";
export { SEED_PLAN, seededToolCalls, seededUntested, type SeedStep } from "./quality-seed-plan";

/** The SDK types any JSON value as `structuredContent`; every product tool answers with an object. */
type ProductResult = CallToolResult & { structuredContent?: Record<string, unknown> };

/** Privileged owner handle: never serialize; return only metadata to discovery artifacts. */
export async function createPartyWorld<V extends WorldVariant = "new">(options: {
  variant?: V;
  seed: number;
  sourceSha: string;
  executionSha: string;
  signal?: AbortSignal;
  budgetMs?: number;
  /** A supervised CLI worker owns the containing group, including this backend. */
  parentOwnsProcessGroup?: boolean;
  afterAcquire?: (stage: InitializationStage, db: TestDb) => Promise<void>;
  /** Test-only interruption point after the verdict wait begins listening for abort. */
  onVerdictWait?: () => void;
  /** Test-only fault hook, awaited before each seeding move is sent. */
  beforeSeedStep?: (
    step: SeedStep,
    owned: { db: TestDb; refs: ReadonlyMap<string, string>; pid: number | undefined },
  ) => Promise<void>;
  /** Test-only: break one part of a delivery world's own delivery. */
  deliveryFault?: DeliveryFault;
}) {
  const variant: WorldVariant = options.variant ?? "new";
  const version = WORLD_VARIANT_VERSIONS[variant];
  const budget = options.budgetMs ?? 1_800_000;
  if (
    !Number.isInteger(budget) ||
    budget < 1 ||
    budget > 1_800_000 ||
    !Number.isSafeInteger(options.seed)
  )
    throw new Error("invalid world options");
  const deadline = Date.now() + budget;
  const signal = AbortSignal.any([
    AbortSignal.timeout(budget),
    ...(options.signal ? [options.signal] : []),
  ]);
  const resources = new QualityResources();
  const clients = new Map<ConnectionId, Client>();
  const observers = new Map<ConnectionId, ReturnType<typeof scopeRefusalObserver>>();
  const manifests = new Map<ConnectionId, ListToolsResult>();
  let closing: Promise<void> | undefined;
  let closed = false;
  const close = () =>
    (closing ??= (async () => {
      closed = true;
      if (!(await resources.close()))
        throw new QualityCleanupFailure("quality world cleanup failed", {
          cause: cleanupCause(resources.failures()),
        });
    })());
  const abort = () => {
    void close().catch(() => {});
  };
  const bounded = <T>(work: Promise<T>) =>
    new Promise<T>((resolve, reject) => {
      const interrupted = () => reject(new Error("quality initialization interrupted"));
      signal.addEventListener("abort", interrupted, { once: true });
      work.then(resolve, reject).finally(() => signal.removeEventListener("abort", interrupted));
      if (signal.aborted) interrupted();
    });
  resources.add(async () => {
    signal.removeEventListener("abort", abort);
  }, "signal");
  // Advanced before each stage so an initialization failure names where it was.
  let stage: FailureStage = "database";
  try {
    signal.throwIfAborted();
    const database = await createTestDb({ timeoutMs: Math.min(budget, 30000) });
    resources.add(() => database.drop(), "database");
    signal.addEventListener("abort", abort, { once: true });
    signal.throwIfAborted();
    const acquired = async (at: InitializationStage) => {
      await bounded(options.afterAcquire?.(at, database) ?? Promise.resolve());
      signal.throwIfAborted();
    };
    await acquired("database");
    stage = "fixture";
    const fixture = await bounded(seedPartyFixture(database, version));
    await acquired("fixture");
    const ownGroup = !options.parentOwnsProcessGroup;
    const fault = options.deliveryFault;
    // Only this state owns sinks and a worker. They release in reverse: the worker, the
    // backend, the two sinks, then the clone — the worker has exited before its clone drops.
    let sinks:
      | {
          mail: Awaited<ReturnType<typeof startMailSink>>;
          webhook: Awaited<ReturnType<typeof startWebhookSink>>;
        }
      | undefined;
    if (ownsDelivery(variant)) {
      stage = "delivery";
      // A sink is awaited to completion and then owned. An abort that closed the world while
      // it was starting has already emptied the registry, so that sink is closed here.
      const owned = async <T extends { close(): Promise<void> }>(starting: Promise<T>) => {
        const sink = await starting;
        if (closed) {
          await sink.close();
          throw new Error("quality initialization interrupted");
        }
        resources.add(() => sink.close(), "sink");
        return sink;
      };
      const mail = await owned(startMailSink());
      const webhook = await owned(startWebhookSink());
      signal.throwIfAborted();
      sinks = { mail, webhook };
    }
    const ports = sinks && { mailPort: sinks.mail.port, webhookPort: sinks.webhook.port };
    stage = "process";
    const backend = startQualityBackend(database.url, signal, ownGroup, ports);
    resources.add(() => stopQualityProcess(backend.child, ownGroup), "process");
    // Attach rejection before a fault hook can delay/reject readiness consumption.
    void backend.ready.catch(() => {});
    await acquired("process");
    const origin = await backend.ready;
    let delivery:
      | (NonNullable<typeof sinks> & ReturnType<typeof startQualityDeliveryWorker>)
      | undefined;
    if (sinks && ports) {
      stage = "delivery";
      const worker = startQualityDeliveryWorker(database.url, ports, signal, ownGroup);
      resources.add(async () => {
        await stopQualityProcess(worker.child, ownGroup);
        if (fault === "worker-stop") throw new Error("quality delivery worker stop fault");
      }, "delivery-worker");
      void worker.ready.catch(() => {});
      if (fault === "worker") worker.child.kill("SIGKILL");
      await bounded(worker.ready);
      delivery = { ...sinks, ...worker };
      stage = "process";
    }
    function connection(id: ConnectionId) {
      const secret = fixture.connections.get(id);
      if (!secret || closed) throw new Error("quality connection unavailable");
      return {
        endpoint: `${origin}${secret.realm === "employer" ? "/mcp/org" : "/mcp"}`,
        authorization: `Bearer ${secret.token}`,
      };
    }
    /** What the owner's SQL reads on this connection's credential row: its scopes, and whether it is revoked. */
    const credential = async (id: ConnectionId) => {
      const secret = fixture.connections.get(id);
      if (!secret) return undefined;
      const table =
        secret.realm === "employer"
          ? "staff_auth_oauth_access_tokens"
          : "candidate_auth_oauth_access_tokens";
      const [row] = (
        await database.pool.query<{ scopes: string[]; revoked: boolean }>(
          `SELECT scopes, revoked IS NOT NULL AS revoked FROM ${table} WHERE token=$1`,
          [hashOAuthToken(secret.token)],
        )
      ).rows;
      return row;
    };
    const revoked = async (id: ConnectionId) => (await credential(id))?.revoked === true;
    async function client(id: ConnectionId) {
      if (closed) throw new Error("quality world closed");
      signal.throwIfAborted();
      let c = clients.get(id);
      if (!c) {
        c = new Client(
          { name: "quality-party", version },
          { jsonSchemaValidator: qualityValidator },
        );
        clients.set(id, c);
        const owned = c;
        resources.add(() => owned.close(), "client");
        const config = connection(id);
        const secret = fixture.connections.get(id);
        if (!secret) throw new Error("quality connection unavailable");
        const observer = scopeRefusalObserver({
          ...config,
          scopes: secret.scopes,
          revoked: () => revoked(id),
        });
        observers.set(id, observer);
        const before = stage;
        stage = "connection";
        await c.connect(
          new StreamableHTTPClientTransport(new URL(config.endpoint), {
            requestInit: { headers: { authorization: config.authorization } },
            fetch: async (input, init) => {
              const response = await observer.fetch(input, init);
              // The client reports a scope refusal without the server's answer, which a failed
              // call has to name; an observed refusal never reaches this line.
              if (response.status === 403)
                throw new Error(`Error POSTing to endpoint: ${await response.text()}`);
              return response;
            },
          }),
          { timeout: MCP_REQUEST_TIMEOUT_MS },
        );
        await acquired("connection");
        stage = before;
      }
      return c;
    }
    const call = async (
      id: ConnectionId,
      name: string,
      args: Record<string, unknown>,
      options?: { observeScopeRefusal: true },
    ) => {
      // A raw tools/call rather than callTool: protocol validation stays, a success is checked
      // against the listed output schema below, and an error result is data whatever it carries.
      const c = await client(id);
      const request = () =>
        c.request(
          { method: "tools/call", params: { name, arguments: args } },
          {
            timeout: MCP_REQUEST_TIMEOUT_MS,
            signal,
          },
        );
      const observer = observers.get(id);
      if (!observer) throw new Error("quality observer unavailable");
      const answer = options?.observeScopeRefusal
        ? observer.observe(name, args, request, signal)
        : request();
      // The entrance answers a name it does not serve with a protocol error; it is data too.
      const result = (await answer.catch((error: unknown) => {
        if (!(error instanceof ProtocolError) || error.code !== ProtocolErrorCode.InvalidParams)
          throw error;
        return { isError: true, content: [{ type: "text", text: error.message }] };
      })) as ProductResult;
      const tool = manifests.get(id)?.tools.find((t) => t.name === name);
      const isOutputSchemaMismatch =
        !result.isError &&
        tool?.outputSchema &&
        (!result.structuredContent ||
          !qualityValidator.getValidator(tool.outputSchema)(result.structuredContent).valid);
      if (isOutputSchemaMismatch) throw new Error("quality output schema mismatch");
      return result;
    };
    const listTools = async (id: ConnectionId) => {
      try {
        const listed = await (await client(id)).listTools();
        manifests.set(id, listed);
        return listed;
      } catch (error) {
        // A revoked connection can list nothing; what it listed while it stood is kept.
        const kept = manifests.get(id);
        if (kept && !closed && (await revoked(id))) return kept;
        throw error;
      }
    };
    const untested: QualityStage[] = [
      "publication",
      "matching-index",
      "disclosure",
      "interview",
      ...(delivery ? DELIVERY_UNREACHED : (["notification-delivery"] as const)),
    ];
    // Taken once, just before the first move that depends on the time.
    let anchor: Date | undefined;
    const plan = SEED_PLAN[variant];
    const planned = (name: SeedStep) => plan.includes(name);
    if (plan.length > 0) {
      stage = "seed";
      const refs = fixture.refs;
      const seeded: SeedStep[] = [];
      // The first version's seeding stays as its records were made; the later ones also hold
      // each answer to the tool's listed output schema, read once per connection.
      const seedManifests = new Map<ConnectionId, ListToolsResult>();
      const outputSchemaOf = async (id: ConnectionId, tool: string) => {
        if (version === "party-world-1") return undefined;
        let listed = seedManifests.get(id);
        if (!listed) {
          listed = await (await client(id)).listTools();
          seedManifests.set(id, listed);
        }
        const schema = listed.tools.find((t) => t.name === tool)?.outputSchema;
        if (!schema) throw new Error("quality seeded tool has no output schema");
        return schema;
      };
      const step = async (
        name: SeedStep,
        id: ConnectionId,
        tool: string,
        args: () => Record<string, unknown> | Promise<Record<string, unknown>>,
      ) => {
        const schema = await outputSchemaOf(id, tool);
        await bounded(
          options.beforeSeedStep?.(name, { db: database, refs, pid: backend.child.pid }) ??
            Promise.resolve(),
        );
        signal.throwIfAborted();
        // One send per move: a refusal fails the world, it is never retried.
        const result = await call(id, tool, await args());
        if (result.isError) throw new Error(`quality seeded ${name} failed`);
        if (
          schema &&
          (!result.structuredContent ||
            !qualityValidator.getValidator(schema)(result.structuredContent).valid)
        )
          throw new Error(`quality seeded ${name} answered out of shape`);
        seeded.push(name);
        untested.push(name);
        return result.structuredContent;
      };
      // A setting loosened before the stage is reached is the only one that opens anything.
      if (planned("disclosure-setting"))
        await step("disclosure-setting", "C1", "set_disclosure_policy", () => ({
          personId: refs.get("C1"),
          subject: "email",
          policy: "on_match",
        }));
      // The candidate's own interested, then the employer's move — the
      // proposal — which completes mutual and opens the pair's chat.
      await step("candidate-interest", "C1", "express_interest", () => ({
        actorPersonId: refs.get("C1"),
        jobId: refs.get("A"),
        direction: "person_to_job",
        kind: "interested",
      }));
      await step("employer-proposal", "S1", "propose_jobs", async () => ({
        actorPersonId: refs.get("S1"),
        personToken: (
          await database.pool.query("SELECT subject_token FROM persons WHERE id=$1", [
            refs.get("C1"),
          ])
        ).rows[0].subject_token,
        jobIds: [refs.get("A")],
      }));
      const response = await call("C1", "list_conversations", { personId: refs.get("C1") });
      const content = response.structuredContent as
        | { conversations?: { threadId: string }[] }
        | undefined;
      const threadId = content?.conversations?.[0]?.threadId;
      if (!threadId) throw new Error("quality seeded thread unavailable");
      refs.set("thread", threadId);
      if (planned("opening-message"))
        await step("opening-message", "C1", "reply_to_conversation", () => ({
          personId: refs.get("C1"),
          threadId,
          body: "Synthetic opening: can we discuss office days?",
        }));
      if (planned("slot-proposal")) {
        const offsets = (
          SLOT_OFFSETS_MS as Partial<Record<WorldVariant, { startsAt: number; endsAt: number }>>
        )[variant];
        if (!offsets) throw new Error("quality seed plan not followed");
        const at = (offsetMs: number) => new Date((anchor?.getTime() ?? 0) + offsetMs);
        const proposed = (await step(
          "slot-proposal",
          "S1",
          "propose_conversation_interview_slot",
          () => {
            anchor = new Date();
            return {
              personId: refs.get("C1"),
              jobId: refs.get("A"),
              startsAt: at(offsets.startsAt).toISOString(),
              endsAt: at(offsets.endsAt).toISOString(),
            };
          },
        )) as { slot?: { slotId?: unknown; candidacyId?: unknown } } | undefined;
        const slotId = proposed?.slot?.slotId;
        const candidacyId = proposed?.slot?.candidacyId;
        if (typeof slotId !== "string" || typeof candidacyId !== "string")
          throw new Error("quality seeded slot unavailable");
        refs.set("slot", slotId);
        refs.set("candidacy", candidacyId);
        if (planned("slot-response")) {
          await step("slot-response", "C1", "respond_interview_slot", () => ({
            personId: refs.get("C1"),
            slotId,
            response: "accepted",
          }));
          await step("slot-confirmation", "S1", "confirm_interview_slot", () => ({ slotId }));
          await step("interview-verdict", "S1", "record_interview_verdict", async () => {
            // A verdict is taken only once the interview's end has passed on the real clock.
            const remaining = at(offsets.endsAt).getTime() - Date.now();
            const waiting = bounded(
              new Promise<void>((resolve) => {
                const timer = setTimeout(resolve, Math.max(0, remaining) + VERDICT_MARGIN_MS);
                signal.addEventListener("abort", () => clearTimeout(timer), { once: true });
              }),
            );
            options.onVerdictWait?.();
            await waiting;
            return { candidacyId, slotId, verdict: "passed" };
          });
        }
      }
      if (planned("material-registration")) {
        // Pasted text: a document that reaches a company in two calls, with no file store.
        const registered = (await step("material-registration", "C1", "register_material", () => ({
          personId: refs.get("C1"),
          pastedText: "Synthetic portfolio notes\nA made-up summary of made-up engineering work.",
        }))) as { material?: { id?: unknown } } | undefined;
        const materialId = registered?.material?.id;
        if (typeof materialId !== "string") throw new Error("quality seeded material unavailable");
        refs.set("material", materialId);
        await step("material-share", "C1", "grant_material_share", () => ({
          personId: refs.get("C1"),
          materialId,
          conversationId: threadId,
        }));
        // The registration queued an import, and this world runs no worker for it.
        untested.push("material-import");
      }
      if (delivery) {
        // The world is returned only once its own delivery has been seen to work end to
        // end: the match's notice, queued by seeding, reaches C1 on both sinks.
        stage = "delivery";
        if (fault === "mail-sink") await delivery.mail.close();
        await bounded(delivery.drain(DELIVERY_TASKS));
        const arrived =
          delivery.mail.received.some((mail) => mail.to.includes("C1@example.invalid")) &&
          delivery.webhook.received.some(
            (post) => post.path === new URL(DELIVERY_WEBHOOK_URL).pathname && post.signed,
          );
        if (!arrived) throw new Error("quality delivery preparation failed");
        // Delivered by the world itself, before any recorded operation: unexamined.
        untested.push("seed-delivery");
      }
      if (seeded.join(" ") !== plan.join(" ")) throw new Error("quality seed plan not followed");
    }
    // What this world performed, move by move, is what the state's own list names.
    if (untested.join(" ") !== seededUntested(variant).join(" "))
      throw new Error("quality seed plan not followed");
    signal.throwIfAborted();
    return {
      metadata: {
        fixtureVersion: version as WorldFixtureVersion<V>,
        variant: variant as V,
        seed: options.seed,
        clock: {
          kind: "relative" as const,
          anchor: (anchor ?? new Date()).toISOString(),
          offsetMs: 0,
        },
        sourceSha: options.sourceSha,
        executionSha: options.executionSha,
        untested,
      },
      owner: {
        database,
        refs: fixture.refs,
        connection,
        secrets: () => [...fixture.connections.values()].map((c) => c.token),
        credential,
        // The panel's revoke shape: the row is stamped `revoked`,
        // never deleted, and the next request reads it as gone.
        revoke: async () => {
          const token = fixture.connections.get("revocable")?.token;
          await database.pool.query(
            "UPDATE candidate_auth_oauth_access_tokens SET revoked = now() WHERE token=$1 AND revoked IS NULL",
            [token === undefined ? undefined : hashOAuthToken(token)],
          );
        },
        /**
         * A delivery world's sinks and worker; no other state has one. `drain` runs the
         * named tasks of the pinned set once, and nothing is delivered between drains.
         */
        delivery: delivery && {
          mail: delivery.mail,
          webhook: delivery.webhook,
          sms: delivery.sms as readonly string[],
          drain: (tasks: readonly string[] = DELIVERY_TASKS) => bounded(delivery.drain(tasks)),
        },
        diagnostics: () => ({
          pid: backend.child.pid,
          origin,
          closed,
          expired: Date.now() >= deadline,
          exited: backend.child.exitCode !== null || backend.child.signalCode !== null,
          ...(delivery
            ? {
                worker: {
                  pid: delivery.child.pid,
                  exited: delivery.child.exitCode !== null || delivery.child.signalCode !== null,
                },
              }
            : {}),
        }),
      },
      call,
      listTools,
      close,
    };
  } catch (cause) {
    await close();
    throw new Error(`quality world initialization failed during ${stage}`, { cause });
  }
}
export type PartyWorld = Awaited<ReturnType<typeof createPartyWorld<WorldVariant>>>;

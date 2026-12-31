import type { ChildProcess } from "node:child_process";
import net from "node:net";
import { createPersonWebhookEndpoint } from "@matchwire/db";
import { createTestDb, type TestDb } from "@matchwire/db/testing";
import { afterAll, afterEach, beforeAll, expect, it, vi } from "vitest";
import { DELIVERY_PHONE, DELIVERY_WEBHOOK_URL } from "./testing/quality-fixture";
import { createPartyWorld, type PartyWorld } from "./testing/quality-party-world";
import { DELIVERY_TASKS } from "./testing/quality-delivery-tasks";
import { QualityCleanupFailure } from "./testing/quality-resources";

// Every product child a world starts or stops, and every clone drop, in the order it happened.
const seen = vi.hoisted(() => ({
  workers: [] as ChildProcess[],
  backends: [] as { child: ChildProcess; delivery: unknown }[],
  events: [] as string[],
  ports: [] as number[],
}));
vi.mock("./testing/quality-process", async (original) => {
  const actual = await original<typeof import("./testing/quality-process")>();
  return {
    ...actual,
    startQualityBackend: (...args: Parameters<typeof actual.startQualityBackend>) => {
      const backend = actual.startQualityBackend(...args);
      seen.backends.push({ child: backend.child, delivery: args[3] });
      return backend;
    },
    stopQualityProcess: async (...args: Parameters<typeof actual.stopQualityProcess>) => {
      await actual.stopQualityProcess(...args);
      seen.events.push(`stopped:${args[0].pid}`);
    },
  };
});
vi.mock("./testing/quality-delivery-process", async (original) => {
  const actual = await original<typeof import("./testing/quality-delivery-process")>();
  return {
    ...actual,
    startQualityDeliveryWorker: (...args: Parameters<typeof actual.startQualityDeliveryWorker>) => {
      const worker = actual.startQualityDeliveryWorker(...args);
      seen.workers.push(worker.child);
      seen.ports.push(args[1].mailPort, args[1].webhookPort);
      return worker;
    },
  };
});
// Lets one test act at the instant a sink has started and is not yet owned by its world.
const sinkStarted = vi.hoisted(() => ({ mail: undefined as ((port: number) => void) | undefined }));
vi.mock("./testing/quality-delivery-sinks", async (original) => {
  const actual = await original<typeof import("./testing/quality-delivery-sinks")>();
  return {
    ...actual,
    startMailSink: async () => {
      const sink = await actual.startMailSink();
      sinkStarted.mail?.(sink.port);
      return sink;
    },
  };
});
vi.mock("@matchwire/db/testing", async (original) => {
  const actual = await original<typeof import("@matchwire/db/testing")>();
  return {
    ...actual,
    createTestDb: async (...args: Parameters<typeof actual.createTestDb>) => {
      const database = await actual.createTestDb(...args);
      const drop = database.drop.bind(database);
      database.drop = async () => {
        seen.events.push(`drop:${new URL(database.url).pathname.slice(1)}`);
        await drop();
      };
      return database;
    },
  };
});

const sha = "a".repeat(40);
const worlds: PartyWorld[] = [];
let observer: TestDb;
beforeAll(async () => {
  observer = await createTestDb();
});
afterAll(async () => {
  await observer.drop();
});
afterEach(async () => {
  for (const world of worlds.splice(0)) await world.close().catch(() => {});
  seen.workers.length = seen.backends.length = seen.events.length = seen.ports.length = 0;
});
type Options = Partial<Parameters<typeof createPartyWorld>[0]>;
const create = (options: Options = {}) => {
  let clone = "";
  const world = createPartyWorld({
    seed: 17,
    sourceSha: sha,
    executionSha: sha,
    variant: "delivery-open",
    ...options,
    afterAcquire: async (stage, db) => {
      if (stage === "database") clone = new URL(db.url).pathname.slice(1);
      await options.afterAcquire?.(stage, db);
    },
  });
  return { world, clone: () => clone };
};
const open = async (options: Options = {}) => {
  const created = create(options);
  const world = await created.world;
  worlds.push(world);
  return { world, clone: created.clone() };
};
const rows = async (world: PartyWorld, sql: string, values: unknown[] = []) =>
  (await world.owner.database.pool.query(sql, values)).rows;
const delivery = (world: PartyWorld) => {
  if (!world.owner.delivery) throw new Error("not a delivery world");
  return world.owner.delivery;
};
const groupGone = (child: ChildProcess) => {
  try {
    process.kill(-child.pid!, 0);
    return false;
  } catch {
    return child.exitCode !== null || child.signalCode !== null;
  }
};
const refuses = (port: number) =>
  new Promise<boolean>((resolve) => {
    const socket = net.connect({ port, host: "127.0.0.1" });
    socket.once("connect", () => resolve(false)).once("error", () => resolve(true));
    socket.once("close", () => socket.destroy());
  });
/** Nothing a world owned is left: no process group, no open sink, no clone. */
const released = async (clone: string, opened: number[] = []) => {
  expect(seen.workers.length + seen.backends.length).toBeGreaterThan(0);
  // Every sink this world's worker was pointed at, beside the ones the caller saw open.
  const handed = seen.backends.flatMap(({ delivery }) =>
    Object.values((delivery ?? {}) as Record<string, number>),
  );
  const ports = [...new Set([...seen.ports, ...handed, ...opened])];
  expect(ports.length).toBeGreaterThanOrEqual(seen.workers.length * 2);
  expect(seen.workers.map(groupGone)).toEqual(seen.workers.map(() => true));
  expect(seen.backends.map(({ child }) => groupGone(child))).toEqual(seen.backends.map(() => true));
  for (const port of ports) expect(await refuses(port)).toBe(true);
  expect(clone).toMatch(/^mw_test_/);
  expect(
    (await observer.pool.query("SELECT datname FROM pg_database WHERE datname=$1", [clone])).rows,
  ).toEqual([]);
  // The clone is dropped only after every product child of this world has been stopped.
  const drop = seen.events.indexOf(`drop:${clone}`);
  expect(drop).toBeGreaterThanOrEqual(0);
  for (const child of [...seen.workers, ...seen.backends.map((backend) => backend.child)]) {
    const stopped = seen.events.indexOf(`stopped:${child.pid}`);
    expect(stopped).toBeGreaterThanOrEqual(0);
    expect(stopped).toBeLessThan(drop);
  }
};
const outside = (world: PartyWorld) =>
  rows(
    world,
    `SELECT id::text, task_identifier AS task, attempts, locked_at FROM graphile_worker.jobs
     WHERE task_identifier <> ALL($1::text[]) ORDER BY id`,
    [[...DELIVERY_TASKS]],
  );
const pending = (world: PartyWorld) =>
  rows(
    world,
    // Everything a leftover would need to name its own cause in a failed run's log.
    `SELECT task_identifier AS task, attempts, last_error, locked_at IS NOT NULL AS held,
       run_at > now() AS rescheduled
     FROM graphile_worker.jobs WHERE task_identifier = ANY($1::text[])`,
    [[...DELIVERY_TASKS]],
  );

/** W6, on a world another case has finished with: the registration guard and the send-time guard. */
const refusesLoopback = async (world: PartyWorld) => {
  const { mail, webhook, drain } = delivery(world);
  const c1 = world.owner.refs.get("C1")!;
  const loopback = `http://127.0.0.1:${webhook.port}/c1`;
  await expect(
    createPersonWebhookEndpoint(world.owner.database.db, c1, { url: loopback }),
  ).rejects.toThrow(/not_https/);
  await expect(
    createPersonWebhookEndpoint(world.owner.database.db, c1, {
      url: `https://127.0.0.1:${webhook.port}/c1`,
    }),
  ).rejects.toThrow(/private_address/);
  expect(await rows(world, "SELECT url FROM person_webhook_endpoints")).toEqual([
    { url: DELIVERY_WEBHOOK_URL },
  ]);

  // The row is rewritten from outside the product; the next delivery re-guards it at send time.
  await rows(world, "UPDATE person_webhook_endpoints SET url=$1", [loopback]);
  const before = { mail: mail.received.length, webhook: webhook.received.length };
  const earlier = (await rows(world, "SELECT id FROM person_webhook_deliveries")).map(
    (row) => row.id,
  );
  const slotId = world.owner.refs.get("slot");
  const accepted = await world.call("C1", "respond_interview_slot", {
    personId: c1,
    slotId,
    response: "accepted",
  });
  const confirmed = await world.call("S1", "confirm_interview_slot", { slotId });
  expect([accepted.isError, confirmed.isError]).not.toContain(true);
  await drain();
  const attempts = await rows(
    world,
    "SELECT status, last_error FROM person_webhook_deliveries WHERE id <> ALL($1::uuid[])",
    [earlier],
  );
  expect(attempts.length).toBeGreaterThan(0);
  for (const attempt of attempts) {
    expect(attempt.status).toBe("failed");
    expect(attempt.last_error).toMatch(
      /^url refused by the SSRF guard: fetch target refused \(not_https\)/,
    );
  }
  expect(webhook.received.length).toBe(before.webhook);
  // The same events still reach the mail sink: only the refused target is lost.
  expect(mail.received.length).toBeGreaterThan(before.mail);
  expect(await pending(world)).toEqual([]);
};

it("starts delivery-open on the third foundation with the notice on both sinks, and refuses a loopback webhook target", async () => {
  const { world } = await open();
  const c1 = world.owner.refs.get("C1");
  expect(world.metadata).toMatchObject({
    fixtureVersion: "party-world-3",
    variant: "delivery-open",
  });
  // C1's three entrances, as rows: one verified address of three, a contact number, an endpoint.
  expect(
    await rows(
      world,
      "SELECT email, email_verified FROM candidate_auth_users WHERE person_id=$1 ORDER BY email",
      [c1],
    ),
  ).toEqual([
    { email: "C1@example.invalid", email_verified: true },
    { email: "reader@example.invalid", email_verified: false },
    { email: "revocable@example.invalid", email_verified: false },
  ]);
  expect(
    await rows(world, "SELECT phone, phone_contact_use FROM persons WHERE id=$1", [c1]),
  ).toEqual([{ phone: DELIVERY_PHONE, phone_contact_use: true }]);
  expect(
    await rows(world, "SELECT person_id, url, active, kinds FROM person_webhook_endpoints"),
  ).toEqual([{ person_id: c1, url: DELIVERY_WEBHOOK_URL, active: true, kinds: null }]);
  // The same state as slot-proposed otherwise: one proposed slot, the chat, the references.
  expect(await rows(world, "SELECT status, candidate_response FROM interview_slots")).toEqual([
    { status: "proposed", candidate_response: null },
  ]);
  expect(["thread", "slot", "candidacy"].every((name) => world.owner.refs.has(name))).toBe(true);

  const { mail, webhook, sms } = delivery(world);
  expect(mail.received.some((received) => received.to.includes("C1@example.invalid"))).toBe(true);
  expect(mail.received.flatMap((received) => received.to).sort()).toEqual(
    mail.received
      .flatMap((received) => received.to)
      .filter((to) => ["C1@example.invalid", "s1@example.invalid"].includes(to))
      .sort(),
  );
  expect(webhook.received.length).toBeGreaterThan(0);
  expect(webhook.received.every((post) => post.path === "/c1" && post.signed)).toBe(true);
  expect(sms).toEqual([]);
  expect(await pending(world)).toEqual([]);
  const diagnostics = world.owner.diagnostics();
  expect(diagnostics.worker).toMatchObject({ pid: seen.workers[0]?.pid, exited: false });
  expect(seen.backends[0]?.delivery).toEqual({ mailPort: mail.port, webhookPort: webhook.port });
  await refusesLoopback(world);
}, 90_000);

it.each([
  ["worker", "quality delivery worker unavailable"],
  ["mail-sink", "quality delivery preparation failed"],
] as const)(
  "fails world creation during delivery when %s is taken away, and leaves nothing",
  async (deliveryFault, message) => {
    const created = create({ deliveryFault });
    const failure = await created.world.then(
      () => undefined,
      (error: Error) => error,
    );
    expect(failure?.message).toBe("quality world initialization failed during delivery");
    expect((failure?.cause as Error | undefined)?.message).toBe(message);
    expect(seen.workers).toHaveLength(1);
    await released(created.clone());
  },
  60_000,
);

it("never touches the jobs outside the pinned set, and a normal close releases worker, backend, sinks and clone", async () => {
  const { world, clone } = await open();
  const { mail, webhook } = delivery(world);
  const before = await outside(world);
  expect(before.length).toBeGreaterThan(0);
  expect(before.every((job) => job.attempts === 0 && job.locked_at === null)).toBe(true);
  expect(new Set(before.map((job) => job.task.split(":")[0]))).toEqual(new Set(["rag", "agent"]));
  const accepted = await world.call("C1", "respond_interview_slot", {
    personId: world.owner.refs.get("C1"),
    slotId: world.owner.refs.get("slot"),
    response: "accepted",
  });
  expect(accepted.isError).not.toBe(true);
  expect((await pending(world)).length).toBeGreaterThan(0);
  await delivery(world).drain();
  await delivery(world).drain();
  expect(await pending(world)).toEqual([]);
  const after = await outside(world);
  expect(after.slice(0, before.length)).toEqual(before);
  expect(after.every((job) => job.attempts === 0 && job.locked_at === null)).toBe(true);
  // A name outside the set is refused by the world's worker as well.
  await expect(delivery(world).drain(["rag:reindex_person"])).rejects.toThrow("drain refused");
  expect(await outside(world)).toEqual(after);

  expect([await refuses(mail.port), await refuses(webhook.port)]).toEqual([false, false]);
  await world.close();
  expect(world.owner.diagnostics()).toMatchObject({ closed: true, worker: { exited: true } });
  await released(clone, [mail.port, webhook.port]);
  expect(seen.events.at(-1)).toBe(`drop:${clone}`);
}, 60_000);

it("releases everything when the budget ends or the caller aborts while the mail sink is starting", async () => {
  // Control just the world's deadline so slow database setup cannot consume it first.
  const deadline = new AbortController();
  let expired: ReturnType<typeof create>;
  const timeout = vi.spyOn(AbortSignal, "timeout").mockReturnValueOnce(deadline.signal);
  try {
    expired = create({
      budgetMs: 7_000,
      afterAcquire: async (stage) => {
        if (stage === "process") deadline.abort();
      },
    });
    expect(timeout).toHaveBeenCalledExactlyOnceWith(7_000);
  } finally {
    timeout.mockRestore();
  }
  await expect(expired.world).rejects.toThrow(
    /^quality world initialization failed during process$/,
  );
  expect(seen.backends).toHaveLength(1);
  expect(seen.workers).toHaveLength(0);
  await released(expired.clone());
  seen.workers.length = seen.backends.length = seen.events.length = seen.ports.length = 0;

  // Aborted while the mail sink is starting: the world has closed before it could own the
  // sink, and the sink is closed all the same. No backend and no worker were started.
  const early = new AbortController();
  let port = 0;
  sinkStarted.mail = (started) => {
    port = started;
    early.abort();
  };
  const interrupted = create({ signal: early.signal });
  try {
    await expect(interrupted.world).rejects.toThrow(
      "quality world initialization failed during delivery",
    );
  } finally {
    sinkStarted.mail = undefined;
  }
  expect(port).toBeGreaterThan(0);
  expect(await refuses(port)).toBe(true);
  expect([seen.workers, seen.backends]).toEqual([[], []]);
  expect(
    (
      await observer.pool.query("SELECT datname FROM pg_database WHERE datname=$1", [
        interrupted.clone(),
      ])
    ).rows,
  ).toEqual([]);
}, 120_000);

it("a worker that does not stop cleanly fails the close, with everything else still released", async () => {
  const { world, clone } = await open({ deliveryFault: "worker-stop" });
  const { mail, webhook } = delivery(world);
  const failure = await world.close().then(
    () => undefined,
    (error: unknown) => error,
  );
  expect(failure).toBeInstanceOf(QualityCleanupFailure);
  expect(((failure as Error).cause as Error).message).toBe(
    "delivery-worker: quality delivery worker stop fault",
  );
  await released(clone, [mail.port, webhook.port]);
}, 60_000);

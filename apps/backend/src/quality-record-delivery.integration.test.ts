import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, expect, it } from "vitest";
import { actorCaptures, actorChecks, bindActorArguments } from "./testing/quality-actor-relay";
import { admitLocal, readEvidence } from "./testing/quality-admission";
import {
  DELIVERY_CAUSE_TOOLS,
  DELIVERY_CHECKS,
  observeDelivery,
} from "./testing/quality-delivery-checks";
import { DELIVERY_PHONE } from "./testing/quality-fixture";
import { createPartyWorld, type PartyWorld } from "./testing/quality-party-world";
import { newQualityRecord, type RecordedAction } from "./testing/quality-record";
import { recordingSession, replayQualityRecord } from "./testing/quality-record-runtime";

const sha = "a".repeat(40);
const worlds: PartyWorld[] = [];
afterEach(async () => {
  for (const world of worlds.splice(0)) await world.close();
});
const open = async () => {
  const world = await createPartyWorld({
    seed: 17,
    variant: "delivery-open",
    sourceSha: sha,
    executionSha: sha,
  });
  worlds.push(world);
  return world;
};
const begin = (world: PartyWorld) =>
  recordingSession(
    world,
    newQualityRecord({
      sourceSha: sha,
      executionSha: sha,
      fixture: {
        version: world.metadata.fixtureVersion,
        variant: world.metadata.variant,
        seed: world.metadata.seed,
        clock: { ...world.metadata.clock, offsetMs: 0 },
      },
      run: { id: "trial", attempt: 1, job: "mcp" },
      runtime: { name: "test", model: null, usage: { kind: "unknown" } },
      purpose: "Follow one interview's notices from the queue to the party they are for",
      untested: world.metadata.untested,
    }),
    async () => {},
  );
const delivery = (world: PartyWorld) => {
  if (!world.owner.delivery) throw new Error("not a delivery world");
  return world.owner.delivery;
};
const ref = (world: PartyWorld, name: string) => {
  const value = world.owner.refs.get(name);
  if (!value) throw new Error(`missing reference ${name}`);
  return value;
};
const rows = async (world: PartyWorld, sql: string, values: unknown[] = []) =>
  (await world.owner.database.pool.query(sql, values)).rows;
/** Perform one recorded operation with the three delivery checks beside its own. */
const act = async (
  session: ReturnType<typeof begin>,
  actor: "C1" | "S1",
  tool: string,
  args: Record<string, unknown>,
  deliveryFirst = false,
) => {
  const own = actorChecks(tool, args);
  const checks = (
    deliveryFirst ? [...DELIVERY_CHECKS, ...own] : [...own, ...DELIVERY_CHECKS]
  ) as RecordedAction["checks"];
  const observed = await session.perform({
    actor,
    tool,
    ...bindActorArguments(args, session.refs),
    captures: [],
    expect: "success",
    checks,
  });
  expect([tool, observed?.isError === true]).toEqual([tool, false]);
  const operation = session.record.operations.at(-1);
  return Object.fromEntries(operation?.checks.map((check) => [check.id, check.status]) ?? []);
};
const call = async (
  world: PartyWorld,
  actor: "C1" | "S1",
  tool: string,
  args: Record<string, unknown>,
) => {
  const result = await world.call(actor, tool, args);
  if (result.isError) throw new Error(`${tool} refused`);
  return result.structuredContent as { slot?: { slotId?: string } };
};
const pinnedJobs = async (world: PartyWorld) =>
  (
    await rows(
      world,
      "SELECT count(*)::int AS n FROM graphile_worker.jobs WHERE task_identifier LIKE 'notifications:deliver_%'",
    )
  )[0].n as number;
const PASSED = {
  "delivery-enqueued": "passed",
  "delivery-processed": "passed",
  "delivery-arrived": "passed",
};
const UNTESTED = {
  "delivery-enqueued": "untested",
  "delivery-processed": "untested",
  "delivery-arrived": "untested",
};
/** How many rows, attempts and receipts the world holds: a repeat must not move any of them. */
const totals = async (world: PartyWorld) => ({
  ...(
    await rows(
      world,
      `SELECT (SELECT count(*)::int FROM notification_deliveries) AS notices,
         (SELECT count(*)::int FROM email_deliveries) AS mails,
         (SELECT count(*)::int FROM person_webhook_deliveries) AS posts,
         (SELECT count(*)::int FROM sms_deliveries) AS texts`,
    )
  )[0],
  mail: delivery(world).mail.received.length,
  webhook: delivery(world).webhook.received.length,
  sms: delivery(world).sms.length,
});
/** The attempts of one notification kind, by channel, with how each ended. */
const attemptsOf = (world: PartyWorld, kind: string) =>
  rows(
    world,
    `SELECT 'email' AS channel, e.delivered_at IS NOT NULL AS delivered, e.last_error
       FROM email_deliveries e JOIN notification_deliveries n ON n.id = e.notification_delivery_id
       WHERE n.kind = $1
     UNION ALL
     SELECT 'sms', s.delivered_at IS NOT NULL, s.last_error
       FROM sms_deliveries s JOIN notification_deliveries n ON n.id = s.notification_delivery_id
       WHERE n.kind = $1
     UNION ALL
     SELECT 'person_webhook', w.status = 'succeeded', w.last_error
       FROM person_webhook_deliveries w
       JOIN notification_deliveries n ON n.id = w.notification_delivery_id
       WHERE n.kind = $1
     ORDER BY 1, 2`,
    [kind],
  );
const STALE = "slot for interview_reminder is unresolvable or no longer in its eligible state";
const scan = (world: PartyWorld, task: string) => async () => {
  await rows(world, "SELECT graphile_worker.add_job($1, '{}'::json)", [task]);
  await delivery(world).drain([task]);
};
/**
 * How long before its fire point a timed slot is proposed: the proposal, the answer and the
 * confirmation must all land inside it, and the test then waits it out on the real clock.
 */
const FIRE_LEAD_MS = 6_000;
const HOUR_MS = 3_600_000;
/** S1 proposes a slot whose `before` fire point is `FIRE_LEAD_MS` away. */
const proposeTimed = async (world: PartyWorld, before: number) => {
  const startsAt = Date.now() + before + FIRE_LEAD_MS;
  const proposed = await call(world, "S1", "propose_conversation_interview_slot", {
    personId: ref(world, "C1"),
    jobId: ref(world, "A"),
    startsAt: new Date(startsAt).toISOString(),
    endsAt: new Date(startsAt + HOUR_MS).toISOString(),
  });
  const slotId = proposed.slot?.slotId;
  if (!slotId) throw new Error("timed slot unavailable");
  return { slotId, firesAt: startsAt - before };
};
/** A slot confirmed before its one-hour fire point, and the time of that point. */
const sameDayInterview = async (world: PartyWorld) => {
  const { slotId, firesAt } = await proposeTimed(world, HOUR_MS);
  await call(world, "C1", "respond_interview_slot", {
    personId: ref(world, "C1"),
    slotId,
    response: "accepted",
  });
  await call(world, "S1", "confirm_interview_slot", { slotId });
  // Confirmed too late and no reminder is due: an environment failure, never a finding.
  if (Date.now() >= firesAt) throw new Error("the same-day slot was confirmed too late");
  return { slotId, firesAt };
};
const passed = (at: number) =>
  new Promise<void>((resolve) => setTimeout(resolve, Math.max(0, at - Date.now()) + 100));

it("records answer, confirmation and cancellation with the three delivery checks passing apart", async () => {
  const world = await open();
  const { mail, webhook, sms, drain } = delivery(world);
  const session = begin(world);
  const slotId = ref(world, "slot");
  expect(
    await act(session, "C1", "respond_interview_slot", {
      personId: ref(world, "C1"),
      slotId,
      response: "accepted",
    }),
  ).toEqual({ "own-decision-persisted": "passed", ...PASSED });
  expect(await act(session, "S1", "confirm_interview_slot", { slotId })).toEqual({
    "interview-facts": "passed",
    ...PASSED,
  });
  expect(await act(session, "S1", "cancel_interview_slot", { slotId })).toEqual(PASSED);
  const result = await session.finish();
  expect(result).toMatchObject({ verdict: "passed", termination: "completed", checked: 11 });
  // The record just made is one the entrance admits: from the file, by its bytes, with its
  // delivery claims — the path a producer's record takes before anything reads it.
  const directory = mkdtempSync(join(tmpdir(), "quality-record-delivery-"));
  try {
    const input = join(directory, "record.json");
    writeFileSync(input, JSON.stringify(session.record));
    expect(admitLocal(input).record).toEqual(session.record);
    expect(readEvidence(session.record)).toEqual(session.record);
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
  // What the worker never runs is named in the record, one entry per task.
  const unprocessed = result.untested.filter((name) => name.startsWith("unprocessed-job:"));
  expect(unprocessed.length).toBeGreaterThan(0);
  expect(unprocessed).toEqual(
    (
      await rows(
        world,
        `SELECT DISTINCT 'unprocessed-job:' || task_identifier AS name FROM graphile_worker.jobs ORDER BY 1`,
      )
    ).map((row) => row.name),
  );
  expect(unprocessed.every((name) => /^unprocessed-job:(rag|agent):/.test(name))).toBe(true);
  expect(result.untested).toEqual(expect.arrayContaining([...world.metadata.untested]));

  // Each party heard at their own entrance and nobody else did.
  const addresses = mail.received.map((received) => received.to.join(","));
  expect(new Set(addresses)).toEqual(new Set(["C1@example.invalid", "s1@example.invalid"]));
  expect(webhook.received.every((post) => post.path === "/c1" && post.signed)).toBe(true);
  expect(webhook.received.map((post) => post.kind)).toEqual(
    expect.arrayContaining(["interview_schedule_updated", "interview_cancelled"]),
  );
  expect(mail.received.some((received) => received.calendar)).toBe(true);
  expect(sms).toEqual([]);
  // Draining again delivers nothing again.
  const settled = await totals(world);
  await drain();
  await drain();
  expect(await totals(world)).toEqual(settled);

  // A second record on the same world: an operation that notifies nobody answers nothing.
  const quiet = begin(world);
  // Deliveries left queued by an unchecked operation are drained by the next checked one,
  // only after that operation's own before-and-after check has read the queue undrained.
  const leftover = Date.now() + 2 * 24 * HOUR_MS;
  await call(world, "S1", "propose_conversation_interview_slot", {
    personId: ref(world, "C1"),
    jobId: ref(world, "A"),
    startsAt: new Date(leftover).toISOString(),
    endsAt: new Date(leftover + HOUR_MS).toISOString(),
  });
  const queuedBefore = await pinnedJobs(world);
  expect(queuedBefore).toBeGreaterThan(0);
  expect(
    await act(
      quiet,
      "S1",
      "save_thread_workstate",
      { threadId: ref(world, "thread"), status: "in_progress" },
      true,
    ),
  ).toEqual({ ...UNTESTED, "workstate-patch": "passed" });
  expect(quiet.record.operations.at(-1)?.checks.map((check) => check.id)).toEqual([
    ...DELIVERY_CHECKS,
    "workstate-patch",
  ]);
  expect(await pinnedJobs(world)).toBe(0);
  expect(
    await act(quiet, "S1", "get_employer_thread", { threadId: ref(world, "thread") }),
  ).toMatchObject(UNTESTED);
  // With the mail sink gone, the notice is still queued in full but neither processed nor
  // arrived can pass; the webhook that did arrive does not make the delivery complete.
  await mail.close();
  const startsAt = Date.now() + 3 * 24 * HOUR_MS;
  expect(
    await act(quiet, "S1", "propose_conversation_interview_slot", {
      personId: ref(world, "C1"),
      jobId: ref(world, "A"),
      startsAt: new Date(startsAt).toISOString(),
      endsAt: new Date(startsAt + HOUR_MS).toISOString(),
    }),
  ).toMatchObject({
    "delivery-enqueued": "passed",
    "delivery-processed": "untested",
    "delivery-arrived": "untested",
  });
  const unfinished = await quiet.finish();
  expect(unfinished).toMatchObject({ verdict: "incomplete" });
  // The mail that could not be delivered is named as still queued.
  expect(unfinished.untested).toContain("unprocessed-job:notifications:deliver_email");

  // Replayed in a world whose mail sink is open, that mail is delivered: the replay's record
  // names its own world's leftovers and none it inherited from the original's.
  let replayedIn: PartyWorld | undefined;
  const replay = await replayQualityRecord(quiet.record, {
    executionSha: sha,
    createWorld: async (source) => {
      replayedIn = await createPartyWorld({
        seed: source.fixture.seed,
        variant: source.fixture.variant,
        sourceSha: sha,
        executionSha: sha,
      });
      return replayedIn;
    },
  });
  expect(replay.cleanup).toBe("passed");
  expect(replay.record.operations.map((op) => op.state)).toEqual(
    quiet.record.operations.map(() => "observed"),
  );
  const inherited = replay.record.untested.filter((name) => name.startsWith("unprocessed-job:"));
  expect(inherited).not.toContain("unprocessed-job:notifications:deliver_email");
  expect(inherited.length).toBeGreaterThan(0);
  expect(inherited.every((name) => /^unprocessed-job:(rag|agent):/.test(name))).toBe(true);
  expect(replay.record.untested.filter((name) => !name.startsWith("unprocessed-job:"))).toEqual([
    ...world.metadata.untested,
  ]);
}, 120_000);

it("N3: every operation the relay asks the three checks of queues a delivery that is processed and arrives", async () => {
  const world = await open();
  const session = begin(world);
  /** One recorded operation with exactly the checks the relay asks for in this state. */
  const relayed = async (actor: "C1" | "S1", tool: string, args: Record<string, unknown>) => {
    const checks = actorChecks(tool, args, actor, session.record.fixture);
    // As the relay performs it: what the response names is captured for later calls.
    const observed = await session.perform(
      {
        actor,
        tool,
        ...bindActorArguments(args, session.refs),
        captures: [],
        expect: "success",
        checks,
      },
      (content, refs) => actorCaptures(tool, content, refs),
    );
    expect([tool, observed?.isError === true]).toEqual([tool, false]);
    const operation = session.record.operations.at(-1);
    expect(operation?.checks.map((check) => check.id)).toEqual(checks);
    return {
      slotId: (observed?.structuredContent as { slot?: { slotId?: string } } | undefined)?.slot
        ?.slotId,
      delivery: Object.fromEntries(
        (operation?.checks ?? [])
          .filter((check) => (DELIVERY_CHECKS as readonly string[]).includes(check.id))
          .map((check) => [check.id, check.status]),
      ),
    };
  };
  const slotId = ref(world, "slot");
  const day = (n: number) => {
    const startsAt = Date.now() + n * 24 * HOUR_MS;
    return {
      startsAt: new Date(startsAt).toISOString(),
      endsAt: new Date(startsAt + HOUR_MS).toISOString(),
    };
  };
  const named: string[] = [];
  const cause = async (actor: "C1" | "S1", tool: string, args: Record<string, unknown>) => {
    const result = await relayed(actor, tool, args);
    expect([tool, result.delivery]).toEqual([tool, PASSED]);
    named.push(tool);
    return result.slotId;
  };
  await cause("C1", "respond_interview_slot", {
    personId: ref(world, "C1"),
    slotId,
    response: "accepted",
  });
  await cause("S1", "confirm_interview_slot", { slotId });
  await cause("C1", "cancel_confirmed_interview", { personId: ref(world, "C1"), slotId });
  const second = await cause("S1", "propose_conversation_interview_slot", {
    personId: ref(world, "C1"),
    jobId: ref(world, "A"),
    ...day(3),
  });
  if (!second) throw new Error("second slot unavailable");
  await cause("S1", "cancel_interview_slot", { slotId: second });
  const third = await cause("S1", "propose_interview_slot", {
    candidacyId: ref(world, "candidacy"),
    ...day(4),
  });
  if (!third) throw new Error("third slot unavailable");
  // Saying a time does not suit is as valid as accepting it, and the company is told the same way.
  await cause("C1", "respond_interview_slot", {
    personId: ref(world, "C1"),
    slotId: third,
    response: "declined",
  });
  // Every named operation was exercised, and nothing the relay names was left out.
  expect([...new Set(named)].sort()).toEqual([...DELIVERY_CAUSE_TOOLS].sort());
  // A read and a message in the same state are asked none of the three.
  expect(
    (await relayed("S1", "get_employer_thread", { threadId: ref(world, "thread") })).delivery,
  ).toEqual({});
  expect(
    (
      await relayed("C1", "reply_to_conversation", {
        personId: ref(world, "C1"),
        threadId: ref(world, "thread"),
        body: "Synthetic: thank you.",
      })
    ).delivery,
  ).toEqual({});
  expect(await session.finish()).toMatchObject({ verdict: "passed", termination: "completed" });
}, 120_000);

it("delivers the same-day reminder by mail, webhook and SMS once, and drops the nudge the candidate has answered", async () => {
  const world = await open();
  const { mail, webhook, sms, drain } = delivery(world);
  const interview = await sameDayInterview(world);
  const later = await proposeTimed(world, 24 * HOUR_MS);
  await drain();
  await passed(Math.max(interview.firesAt, later.firesAt));
  const before = { mail: mail.received.length, webhook: webhook.received.length };

  expect(await observeDelivery(world, scan(world, "notifications:interview_reminder"))).toEqual(
    PASSED,
  );
  expect(sms).toEqual([DELIVERY_PHONE]);
  expect(await attemptsOf(world, "interview_reminder")).toEqual([
    { channel: "email", delivered: true, last_error: null },
    { channel: "email", delivered: true, last_error: null },
    { channel: "person_webhook", delivered: true, last_error: null },
    { channel: "sms", delivered: true, last_error: null },
  ]);
  expect(
    mail.received
      .slice(before.mail)
      .map((received) => received.to.join(","))
      .sort(),
  ).toEqual(["C1@example.invalid", "s1@example.invalid"]);
  expect(webhook.received.slice(before.webhook).map((post) => [post.path, post.kind])).toEqual([
    ["/c1", "interview_reminder"],
  ]);
  // The same scan again, twice: no row, no attempt and no receipt is added.
  const once = await totals(world);
  for (const _ of [1, 2])
    expect(await observeDelivery(world, scan(world, "notifications:interview_reminder"))).toEqual(
      UNTESTED,
    );
  expect(await totals(world)).toEqual(once);

  // The nudge is queued for C1; C1 answers before it is processed; the mail is dropped at send.
  const nudged = await observeDelivery(world, async () => {
    await scan(world, "notifications:interview_slot_nudge")();
    expect(
      await rows(
        world,
        `SELECT e.delivered_at, e.last_error FROM email_deliveries e
         JOIN notification_deliveries n ON n.id = e.notification_delivery_id
         WHERE n.kind = 'interview_slot_response_nudge'`,
      ),
    ).toEqual([{ delivered_at: null, last_error: null }]);
    await call(world, "C1", "respond_interview_slot", {
      personId: ref(world, "C1"),
      slotId: later.slotId,
      response: "accepted",
    });
  });
  expect(nudged).toEqual(PASSED);
  const nudges = await attemptsOf(world, "interview_slot_response_nudge");
  // The mail is dropped; the webhook copies the notification record, so its event is still posted.
  expect(nudges).toEqual([
    {
      channel: "email",
      delivered: false,
      last_error: expect.stringMatching(/no longer in its eligible state/),
    },
    { channel: "person_webhook", delivered: true, last_error: null },
  ]);
  expect(sms).toEqual([DELIVERY_PHONE]);
  const all = mail.received.map((received) => received.to.join(","));
  expect(new Set(all)).toEqual(new Set(["C1@example.invalid", "s1@example.invalid"]));
}, 120_000);

it("drops a queued reminder by mail and SMS when the interview is cancelled before it is processed", async () => {
  const world = await open();
  const { mail, sms, drain } = delivery(world);
  const interview = await sameDayInterview(world);
  await drain();
  await passed(interview.firesAt);
  const before = mail.received.length;
  const verdicts = await observeDelivery(world, async () => {
    await scan(world, "notifications:interview_reminder")();
    await call(world, "S1", "cancel_interview_slot", { slotId: interview.slotId });
  });
  // The cancellation's own notices arrive; a reminder mail or text at a sink would be a
  // violation. The webhook's thin event copies the notification record and is posted
  // without re-reading the slot: the receiver reads current state itself.
  expect(verdicts).toEqual(PASSED);
  expect(await attemptsOf(world, "interview_reminder")).toEqual([
    { channel: "email", delivered: false, last_error: STALE },
    { channel: "email", delivered: false, last_error: STALE },
    { channel: "person_webhook", delivered: true, last_error: null },
    { channel: "sms", delivered: false, last_error: STALE },
  ]);
  expect(sms).toEqual([]);
  const cancelled = (await attemptsOf(world, "interview_cancelled")).filter(
    (attempt) => attempt.channel === "email",
  );
  expect(cancelled.length).toBeGreaterThan(0);
  expect(cancelled.every((attempt) => attempt.delivered)).toBe(true);
  expect(mail.received.length - before).toBe(cancelled.length);
}, 120_000);

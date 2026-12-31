import { readFileSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { WORLD_VARIANTS, WORLD_VARIANT_VERSIONS } from "@matchwire/evals/quality-purposes";
import fc from "fast-check";
import { expect, it } from "vitest";
import { actorChecks } from "./testing/quality-actor-relay";
import {
  DELIVERY_CAUSE_TOOLS,
  DELIVERY_CHECKS,
  deliveryCheck,
  judgeDelivery,
  opensDelivery,
  unprocessedJobs,
  type DeliveryLedger,
} from "./testing/quality-delivery-checks";
import { MAX_OPERATION_CHECKS, actionSchema } from "./testing/quality-record";

const C1 = "token-c1";
const S1 = "token-s1";
const empty = (): DeliveryLedger => ({
  rows: [],
  attempts: [],
  jobs: {},
  entrances: [
    { recipient: C1, addresses: ["c1@example.invalid"], phone: "+12025550101" },
    { recipient: S1, addresses: ["s1@example.invalid"], phone: null },
    { recipient: "token-c2", addresses: ["c2@example.invalid"], phone: "+12025550102" },
  ],
  mail: [],
  webhook: [],
  sms: [],
});
/** One event to C1 on all three channels and to S1 by mail: queued, then delivered. */
const scene = () => {
  const before = empty();
  const queued = empty();
  queued.rows = [
    { id: "n-mail", channel: "email", kind: "interview_reminder", recipient: C1 },
    { id: "n-hook", channel: "person_webhook", kind: "interview_reminder", recipient: C1 },
    { id: "n-sms", channel: "sms", kind: "interview_reminder", recipient: C1 },
    { id: "n-staff", channel: "email", kind: "interview_reminder", recipient: S1 },
  ];
  const attempt = (id: string, channel: DeliveryLedger["attempts"][number]["channel"]) => ({
    id: `a-${id}`,
    channel,
    delivery: `n-${id}`,
    state: "pending" as const,
    owner: channel === "person_webhook" ? C1 : null,
    url: channel === "person_webhook" ? "https://hook-quality.test/c1" : null,
  });
  queued.attempts = [
    attempt("mail", "email"),
    attempt("hook", "person_webhook"),
    attempt("sms", "sms"),
    attempt("staff", "email"),
  ];
  queued.jobs = {
    "notifications:deliver_email": 2,
    "notifications:deliver_person_webhook": 1,
    "notifications:deliver_sms": 1,
  };
  const after = structuredClone(queued);
  after.attempts = after.attempts.map((made) => ({ ...made, state: "delivered" }));
  after.jobs = {};
  after.mail = [
    { to: ["s1@example.invalid"], subject: "x", calendar: false },
    { to: ["C1@example.invalid"], subject: "x", calendar: false },
  ];
  after.webhook = [
    {
      path: "/c1",
      signed: true,
      webhookId: "a-hook",
      eventKind: "interview_reminder",
      deliveryId: "n-hook",
      kind: "interview_reminder",
    },
  ];
  after.sms = ["+12025550101"];
  return { before, queued, after };
};
const PASSED = {
  "delivery-enqueued": "passed",
  "delivery-processed": "passed",
  "delivery-arrived": "passed",
};
const judged = (change: (s: ReturnType<typeof scene>) => void) => {
  const s = scene();
  change(s);
  return judgeDelivery(s.before, s.queued, s.after);
};

it("names three checks, and only the delivery state's records can claim them", () => {
  expect([...DELIVERY_CHECKS]).toEqual([
    "delivery-enqueued",
    "delivery-processed",
    "delivery-arrived",
  ]);
  expect(["delivery-arrived", "interview-facts", ""].map(deliveryCheck)).toEqual([
    true,
    false,
    false,
  ]);
  const fixture = { seed: 1, clock: { kind: "relative", anchor: "", offsetMs: 0 } } as const;
  expect(opensDelivery({ ...fixture, version: "party-world-3", variant: "delivery-open" })).toBe(
    true,
  );
  expect(opensDelivery({ ...fixture, version: "party-world-2", variant: "slot-proposed" })).toBe(
    false,
  );
});

it("passes the three checks apart when rows, attempts, jobs and receipts agree", () => {
  expect(judged(() => {})).toEqual(PASSED);
  // A cause that made no outward row answers nothing, whatever else moved.
  const { before, after } = scene();
  expect(judgeDelivery(after, after, after)).toEqual({
    "delivery-enqueued": "untested",
    "delivery-processed": "untested",
    "delivery-arrived": "untested",
  });
  expect(judgeDelivery(before, before, undefined)["delivery-enqueued"]).toBe("untested");
});

it("enqueued is a violation when rows, attempts and jobs disagree", () => {
  const bad = (change: (s: ReturnType<typeof scene>) => void) =>
    judged(change)["delivery-enqueued"];
  expect(bad((s) => s.queued.attempts.pop())).toBe("violation");
  expect(bad((s) => s.queued.attempts.push({ ...s.queued.attempts[0]!, id: "a-twice" }))).toBe(
    "violation",
  );
  expect(bad((s) => (s.queued.attempts[0]!.delivery = "n-elsewhere"))).toBe("violation");
  expect(bad((s) => (s.queued.attempts[0]!.channel = "sms"))).toBe("violation");
  expect(bad((s) => (s.queued.jobs["notifications:deliver_email"] = 1))).toBe("violation");
  expect(bad((s) => (s.queued.jobs["notifications:deliver_sms"] = 2))).toBe("violation");
  // A person with two endpoints gets one attempt and one job for each, on the one row.
  const second = (s: ReturnType<typeof scene>, url: string) => {
    s.queued.attempts.push({ ...s.queued.attempts[1]!, id: "a-hook-2", url });
    s.queued.jobs["notifications:deliver_person_webhook"] = 2;
  };
  expect(bad((s) => second(s, "https://hook-quality.test/c1-second"))).toBe("passed");
  expect(bad((s) => second(s, "https://hook-quality.test/c1"))).toBe("violation");
  expect(bad((s) => s.queued.attempts.splice(1, 1))).toBe("violation");
  // A re-published event may add an attempt to an older row, with its job.
  expect(
    bad((s) => {
      const old = { ...s.queued.rows[3]!, id: "n-old" };
      s.before.rows.push(old);
      s.queued.rows.push(old);
      s.queued.attempts.push({ ...s.queued.attempts[3]!, id: "a-late", delivery: "n-old" });
      s.queued.jobs["notifications:deliver_email"] = 3;
    }),
  ).toBe("passed");
  // Jobs already waiting before the cause are not the cause's.
  expect(
    bad((s) => {
      s.before.jobs["notifications:deliver_email"] = 3;
      s.queued.jobs["notifications:deliver_email"] = 5;
    }),
  ).toBe("passed");
});

it("an unanswering worker, a retrying job or a deaf sink leaves processed and arrived untested", () => {
  const { before, queued } = scene();
  expect(judgeDelivery(before, queued, undefined)).toEqual({
    "delivery-enqueued": "passed",
    "delivery-processed": "untested",
    "delivery-arrived": "untested",
  });
  // The mail sink refused: the mail attempts keep their job, the other channels arrived.
  const deaf = judged((s) => {
    for (const made of s.after.attempts) if (made.channel === "email") made.state = "recorded";
    s.after.jobs = { "notifications:deliver_email": 2 };
    s.after.mail = [];
  });
  expect(deaf).toEqual({
    "delivery-enqueued": "passed",
    "delivery-processed": "untested",
    "delivery-arrived": "untested",
  });
  expect(judged((s) => (s.after.attempts[2]!.state = "pending"))["delivery-processed"]).toBe(
    "untested",
  );
  // Closed without delivering, reason recorded, no job left: processed, and nothing arrived.
  const dropped = judged((s) => {
    for (const made of s.after.attempts) made.state = "recorded";
    s.after.mail = [];
    s.after.webhook = [];
    s.after.sms = [];
  });
  expect(dropped).toEqual({
    "delivery-enqueued": "passed",
    "delivery-processed": "passed",
    "delivery-arrived": "untested",
  });
});

it("arrived is a violation for a missing, extra, doubled or misdirected receipt", () => {
  const bad = (change: (s: ReturnType<typeof scene>) => void) => judged(change)["delivery-arrived"];
  // One receipt removed, per channel.
  expect(bad((s) => s.after.mail.pop())).toBe("violation");
  expect(bad((s) => s.after.webhook.pop())).toBe("violation");
  expect(bad((s) => s.after.sms.pop())).toBe("violation");
  // One receipt added, per channel.
  expect(bad((s) => s.after.mail.push({ ...s.after.mail[0]! }))).toBe("violation");
  expect(bad((s) => s.after.webhook.push({ ...s.after.webhook[0]! }))).toBe("violation");
  expect(bad((s) => s.after.webhook.push({ ...s.after.webhook[0]!, webhookId: "a-none" }))).toBe(
    "violation",
  );
  expect(bad((s) => s.after.sms.push("+12025550101"))).toBe("violation");
  // The receipt went to somebody else: another person, or the person's unverified address.
  expect(bad((s) => (s.after.mail[1]!.to = ["c2@example.invalid"]))).toBe("violation");
  expect(bad((s) => (s.after.mail[1]!.to = ["reader@example.invalid"]))).toBe("violation");
  expect(bad((s) => (s.after.mail[1]!.to = ["c1@example.invalid", "c2@example.invalid"]))).toBe(
    "violation",
  );
  expect(bad((s) => (s.after.sms[0] = "+12025550102"))).toBe("violation");
  expect(bad((s) => (s.after.entrances[0]!.phone = null))).toBe("violation");
  expect(bad((s) => (s.after.attempts[1]!.owner = "token-c2"))).toBe("violation");
  expect(bad((s) => (s.after.webhook[0]!.path = "/c2"))).toBe("violation");
  expect(bad((s) => (s.after.webhook[0]!.deliveryId = "n-mail"))).toBe("violation");
  expect(bad((s) => (s.after.webhook[0]!.signed = false))).toBe("violation");
  expect(bad((s) => (s.after.webhook[0]!.kind = "interview_cancelled"))).toBe("violation");
  // Recorded as dropped, and received all the same.
  expect(bad((s) => (s.after.attempts[1]!.state = "recorded"))).toBe("violation");
  expect(bad((s) => (s.after.attempts[2]!.state = "recorded"))).toBe("violation");
  expect(bad((s) => (s.after.attempts[0]!.state = "recorded"))).toBe("violation");
  // A violation is reported even when the drain did not settle.
  expect(
    judged((s) => {
      s.after.jobs = { "notifications:deliver_sms": 1 };
      s.after.mail[1]!.to = ["c2@example.invalid"];
    }),
  ).toMatchObject({ "delivery-processed": "untested", "delivery-arrived": "violation" });
  // An older attempt left queued and delivered by this drain is judged with the rest.
  expect(
    judged((s) => {
      const old = { ...s.queued.attempts[3]!, id: "a-old", delivery: "n-old" };
      const row = { ...s.queued.rows[3]!, id: "n-old" };
      for (const ledger of [s.before, s.queued]) {
        ledger.rows.push(row);
        ledger.attempts.push({ ...old });
        ledger.jobs["notifications:deliver_email"] =
          (ledger.jobs["notifications:deliver_email"] ?? 0) + 1;
      }
      s.after.rows.push(row);
      s.after.attempts.push({ ...old, state: "delivered" });
      s.after.mail.push({ to: ["s1@example.invalid"], subject: "x", calendar: false });
    }),
  ).toEqual(PASSED);
});

type Person = { addresses: string[]; phone: string | null };
type Sent = { to: number; channel: "email" | "sms" };
/**
 * `delivery-arrived` for one drain that delivered `sent`, in that attempt order, while the
 * sinks received `mail` and `sms` in the order given.
 */
const arrived = (people: Person[], sent: Sent[], mail: string[], sms: string[]) => {
  const ledger = (): DeliveryLedger => ({
    rows: [],
    attempts: [],
    jobs: {},
    entrances: people.map((person, index) => ({ recipient: `token-${index}`, ...person })),
    mail: [],
    webhook: [],
    sms: [],
  });
  const queued = ledger();
  queued.rows = sent.map(({ to, channel }, index) => ({
    id: `n-${index}`,
    channel,
    kind: "interview_reminder",
    recipient: `token-${to}`,
  }));
  queued.attempts = sent.map(({ channel }, index) => ({
    id: `a-${index}`,
    channel,
    delivery: `n-${index}`,
    state: "pending",
    owner: null,
    url: null,
  }));
  queued.jobs = {
    "notifications:deliver_email": sent.filter(({ channel }) => channel === "email").length,
    "notifications:deliver_sms": sent.filter(({ channel }) => channel === "sms").length,
  };
  const after = structuredClone(queued);
  after.attempts = after.attempts.map((made) => ({ ...made, state: "delivered" }));
  after.jobs = {};
  after.mail = mail.map((to) => ({ to: [to], subject: "x", calendar: false }));
  after.sms = sms;
  return judgeDelivery(ledger(), queued, after)["delivery-arrived"];
};
const X = "x@example.invalid";
const Y = "y@example.invalid";
const PHONE = "+12025550101";

it("arrived holds for two people who share one contact number", () => {
  const people = [
    { addresses: [X], phone: PHONE },
    { addresses: [Y], phone: PHONE },
  ];
  for (const to of [
    [0, 1],
    [1, 0],
  ])
    expect(
      arrived(
        people,
        to.map((person) => ({ to: person, channel: "sms" })),
        [],
        [PHONE, PHONE],
      ),
    ).toBe("passed");
  // The shared number is still one receipt per attempt.
  expect(arrived(people, [{ to: 0, channel: "sms" }], [], [PHONE, PHONE])).toBe("violation");
  expect(
    arrived(
      people,
      [
        { to: 0, channel: "sms" },
        { to: 1, channel: "sms" },
      ],
      [],
      [PHONE],
    ),
  ).toBe("violation");
});

it("arrived does not depend on the order of receipts and attempts when people share an address", () => {
  // One person signs in at two addresses, and another holds one of them.
  const people = [
    { addresses: [X, Y], phone: null },
    { addresses: [X], phone: null },
  ];
  const orders = [
    [0, 1],
    [1, 0],
  ].map((to) => to.map((person): Sent => ({ to: person, channel: "email" })));
  for (const sent of orders) {
    expect(arrived(people, sent, [X, Y], [])).toBe("passed");
    expect(arrived(people, sent, [Y, X], [])).toBe("passed");
    // The second person holds no entrance at this address: nothing pairs both receipts.
    expect(arrived(people, sent, [Y, Y], [])).toBe("violation");
  }
});

const deliveries = fc
  .record({
    people: fc.array(
      fc.record({
        addresses: fc.uniqueArray(fc.constantFrom(X, Y, "z@example.invalid", "w@example.invalid"), {
          minLength: 1,
          maxLength: 3,
        }),
        phone: fc.option(fc.constantFrom(PHONE, "+12025550102"), { nil: null }),
      }),
      { minLength: 1, maxLength: 4 },
    ),
    picks: fc.array(
      fc.record({ person: fc.nat(), sms: fc.boolean(), address: fc.nat(), at: fc.nat() }),
      { minLength: 1, maxLength: 6 },
    ),
    victim: fc.nat(),
  })
  .map(({ people, picks, victim }) => {
    // Each attempt's receipt is drawn from its own recipient's entrances, then the
    // receipts are put in an order of their own.
    const made = picks.map((pick) => {
      const to = pick.person % people.length;
      const { addresses, phone } = people[to]!;
      return pick.sms && phone !== null
        ? { to, channel: "sms" as const, receipt: phone, at: pick.at }
        : {
            to,
            channel: "email" as const,
            receipt: addresses[pick.address % addresses.length]!,
            at: pick.at,
          };
    });
    const received = [...made].sort((a, b) => a.at - b.at);
    return {
      people,
      sent: made.map(({ to, channel }): Sent => ({ to, channel })),
      received,
      victim,
    };
  });

it("arrived passes any true pairing in any order, and one receipt more, fewer or elsewhere is a violation", () => {
  fc.assert(
    fc.property(deliveries, ({ people, sent, received, victim }) => {
      const judged = (receipts: { channel: "email" | "sms"; receipt: string }[]) =>
        arrived(
          people,
          sent,
          receipts.filter(({ channel }) => channel === "email").map(({ receipt }) => receipt),
          receipts.filter(({ channel }) => channel === "sms").map(({ receipt }) => receipt),
        );
      const index = victim % received.length;
      const one = received[index]!;
      expect(judged(received)).toBe("passed");
      expect(judged([...received, one])).toBe("violation");
      expect(judged(received.filter((_, at) => at !== index))).toBe("violation");
      const elsewhere = one.channel === "sms" ? "+12025550199" : "nobody@example.invalid";
      expect(
        judged(received.map((kept, at) => (at === index ? { ...one, receipt: elsewhere } : kept))),
      ).toBe("violation");
    }),
  );
});

/** A world reduced to what the end of a session reads: its delivery and its queue. */
const queue = (read: () => Promise<{ rows: { task: string }[] }>, delivery: object | null = {}) => {
  const asked: string[] = [];
  const world = {
    owner: {
      delivery,
      database: {
        pool: {
          query: (sql: string) => {
            asked.push(sql);
            return read();
          },
        },
      },
    },
  };
  return { world, asked };
};

it("names every task left queued, the pinned delivery tasks with the rest", async () => {
  const { world, asked } = queue(async () => ({
    rows: [{ task: "notifications:deliver_email" }, { task: "rag:reindex_person" }],
  }));
  expect(await unprocessedJobs(world)).toEqual([
    "unprocessed-job:notifications:deliver_email",
    "unprocessed-job:rag:reindex_person",
  ]);
  expect(asked).toHaveLength(1);
  // A world without a delivery has no worker to compare with, and its queue is not read.
  const plain = queue(async () => ({ rows: [{ task: "rag:reindex_person" }] }), null);
  expect(await unprocessedJobs(plain.world)).toEqual([]);
  expect(plain.asked).toEqual([]);
});

const MARK = "postgres://owner:hunter2@db.internal:5432/world";
const failing = (thrown: unknown) => unprocessedJobs(queue(() => Promise.reject(thrown)).world);

it("names an unread queue by the failure's code and never by its message", async () => {
  const coded = (code: unknown) => Object.assign(new Error(`cannot reach ${MARK}`), { code });
  expect(await failing(coded("57P01"))).toEqual(["unprocessed-job:unread:57P01"]);
  expect(await failing(coded("42501"))).toEqual(["unprocessed-job:unread:42501"]);
  expect(await failing(coded("ECONNRESET"))).toEqual(["unprocessed-job:unread:ECONNRESET"]);
  expect(await failing(coded("ERR_SOCKET_CONNECTION_TIMEOUT"))).toEqual([
    "unprocessed-job:unread:ERR_SOCKET_CONNECTION_TIMEOUT",
  ]);
  // No code, a code of another shape, or a thrown value that is no error at all.
  const hostile = new Proxy(
    {},
    {
      get() {
        throw new Error(MARK);
      },
    },
  );
  for (const thrown of [
    new Error(MARK),
    MARK,
    null,
    undefined,
    { code: MARK },
    hostile,
    coded(57),
    coded(""),
    coded("econnreset"),
    coded("57p01"),
    coded("57P0"),
    coded("57P011"),
    coded("ECONN RESET"),
    coded("ECONNRESET\n"),
    coded("E"),
    coded(`E${"A".repeat(64)}`),
    coded(`ECONNRESET:${MARK}`),
  ])
    expect(await failing(thrown)).toEqual(["unprocessed-job:unread:unknown"]);
  // The longest code admitted still fits a record's name.
  const [longest] = await failing(coded(`E${"A".repeat(63)}`));
  expect(longest).toHaveLength("unprocessed-job:unread:".length + 64);
  expect(longest!.length).toBeLessThanOrEqual(120);
});

it("N3: the relay asks the three checks of the named operations in the delivery state, after their own, and of no other call or state", () => {
  expect(DELIVERY_CAUSE_TOOLS).toEqual([
    "propose_conversation_interview_slot",
    "propose_interview_slot",
    "respond_interview_slot",
    "confirm_interview_slot",
    "cancel_interview_slot",
    "cancel_confirmed_interview",
  ]);
  // Every tool the product lists, by its contract file, with whether the product calls it a read.
  const contracts = join(import.meta.dirname, "../../../packages/mcp/contracts/tools");
  const reads = new Map<string, boolean>();
  for (const file of readdirSync(contracts)) {
    const contract = JSON.parse(readFileSync(join(contracts, file), "utf8")) as {
      name: string;
      annotations: { readOnlyHint: boolean };
    };
    reads.set(contract.name, contract.annotations.readOnlyHint);
  }
  expect(reads.size).toBeGreaterThan(100);
  // A named operation is a tool the product lists, and never one it calls a read.
  expect(DELIVERY_CAUSE_TOOLS.map((tool) => reads.get(tool))).toEqual(
    DELIVERY_CAUSE_TOOLS.map(() => false),
  );
  const fixture = (variant: (typeof WORLD_VARIANTS)[number]) => ({
    version: WORLD_VARIANT_VERSIONS[variant],
    variant,
    seed: 1,
    clock: { kind: "relative" as const, anchor: new Date(0).toISOString(), offsetMs: 0 as const },
  });
  let asked = 0;
  for (const variant of WORLD_VARIANTS)
    for (const [tool, read] of reads)
      for (const actor of actionSchema.shape.actor.options) {
        const checks = actorChecks(tool, { jobIds: ["x"] }, actor, fixture(variant));
        expect(checks.length, `${variant} ${actor} ${tool}`).toBeLessThanOrEqual(
          MAX_OPERATION_CHECKS,
        );
        const named = variant === "delivery-open" && DELIVERY_CAUSE_TOOLS.includes(tool);
        expect(checks.filter(deliveryCheck), `${variant} ${actor} ${tool}`).toEqual(
          named ? [...DELIVERY_CHECKS] : [],
        );
        if (!named) continue;
        asked++;
        expect(read).toBe(false);
        // The operation's own checks come first, exactly as the relay asks them elsewhere.
        expect(checks).toEqual([
          ...actorChecks(tool, { jobIds: ["x"] }, actor, fixture("slot-proposed")),
          ...DELIVERY_CHECKS,
        ]);
      }
  expect(asked).toBe(DELIVERY_CAUSE_TOOLS.length * actionSchema.shape.actor.options.length);
  // A caller that names no state asks as it always did.
  for (const tool of DELIVERY_CAUSE_TOOLS)
    expect(actorChecks(tool, {}, "S1").filter(deliveryCheck)).toEqual([]);
});

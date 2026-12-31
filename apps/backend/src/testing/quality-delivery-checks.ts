import type { MailReceipt, WebhookReceipt } from "./quality-delivery-sinks";
import type { PartyWorld } from "./quality-party-world";
import { DELIVERY_TASKS } from "./quality-delivery-tasks";
import type { QualityRecord } from "./quality-record";

/** The three questions asked of one delivery, each answered on its own. */
export const DELIVERY_CHECKS = [
  "delivery-enqueued",
  "delivery-processed",
  "delivery-arrived",
] as const;
export type DeliveryCheck = (typeof DELIVERY_CHECKS)[number];
export const deliveryCheck = (id: string): id is DeliveryCheck =>
  (DELIVERY_CHECKS as readonly string[]).includes(id);
/** Only a record of the state that owns sinks and a worker can claim a delivery check. */
export const opensDelivery = (fixture: QualityRecord["fixture"]) =>
  fixture.variant === "delivery-open";

/**
 * The operations whose success tells the other party at once: an interview time offered,
 * answered, fixed or called off. Only these are asked the three checks, because a call
 * that queues nothing leaves all three unanswered, and a read never queues anything.
 * A message is not here: its notice waits for a digest no delivery worker runs.
 */
export const DELIVERY_CAUSE_TOOLS: readonly string[] = [
  "propose_conversation_interview_slot",
  "propose_interview_slot",
  "respond_interview_slot",
  "confirm_interview_slot",
  "cancel_interview_slot",
  "cancel_confirmed_interview",
];
/** The relay's rule: which call of a record is asked the three checks. */
export const deliveryCause = (tool: string, fixture: QualityRecord["fixture"]) =>
  opensDelivery(fixture) && DELIVERY_CAUSE_TOOLS.includes(tool);

type Status = "passed" | "violation" | "untested";
export type DeliveryVerdicts = Record<DeliveryCheck, Status>;
const CHANNEL_TASK = {
  email: "notifications:deliver_email",
  person_webhook: "notifications:deliver_person_webhook",
  sms: "notifications:deliver_sms",
} as const satisfies Record<string, (typeof DELIVERY_TASKS)[number]>;
type Channel = keyof typeof CHANNEL_TASK;
const CHANNELS = Object.keys(CHANNEL_TASK) as Channel[];

/**
 * Four independent readings of one world: the outward notification rows, each channel's
 * attempt rows, the pinned tasks' queued jobs and what the sinks received — beside each
 * person's own entrances, read by this module's SQL and not through the product.
 */
export type DeliveryLedger = {
  rows: { id: string; channel: Channel; kind: string; recipient: string }[];
  attempts: {
    id: string;
    channel: Channel;
    delivery: string;
    /** `recorded` is an attempt the product closed without delivering, with its reason kept. */
    state: "pending" | "delivered" | "recorded";
    /** A webhook attempt's endpoint: the token of the person who owns it, and its URL. */
    owner: string | null;
    url: string | null;
  }[];
  jobs: Record<string, number>;
  entrances: { recipient: string; addresses: string[]; phone: string | null }[];
  mail: MailReceipt[];
  webhook: WebhookReceipt[];
  sms: string[];
};

export async function readDeliveryLedger(world: PartyWorld): Promise<DeliveryLedger | undefined> {
  const delivery = world.owner.delivery;
  if (!delivery) return undefined;
  const db = world.owner.database.pool;
  const channels = [...CHANNELS];
  const rows = await db.query<DeliveryLedger["rows"][number]>(
    `SELECT id::text, channel, kind, recipient_token::text AS recipient
     FROM notification_deliveries WHERE channel = ANY($1::text[]) ORDER BY id`,
    [channels],
  );
  const attempts = await db.query<DeliveryLedger["attempts"][number]>(
    `SELECT 'email' AS channel, id::text, notification_delivery_id::text AS delivery,
       CASE WHEN delivered_at IS NOT NULL THEN 'delivered'
            WHEN last_error IS NOT NULL THEN 'recorded' ELSE 'pending' END AS state,
       NULL AS owner, NULL AS url
     FROM email_deliveries
     UNION ALL
     SELECT 'sms', id::text, notification_delivery_id::text,
       CASE WHEN delivered_at IS NOT NULL THEN 'delivered'
            WHEN last_error IS NOT NULL THEN 'recorded' ELSE 'pending' END, NULL, NULL
     FROM sms_deliveries
     UNION ALL
     SELECT 'person_webhook', d.id::text, d.notification_delivery_id::text,
       CASE d.status WHEN 'succeeded' THEN 'delivered' WHEN 'pending' THEN 'pending'
            ELSE 'recorded' END, p.subject_token::text, e.url
     FROM person_webhook_deliveries d
     JOIN person_webhook_endpoints e ON e.id = d.endpoint_id
     JOIN persons p ON p.id = e.person_id
     ORDER BY 2`,
  );
  const jobs = await db.query<{ task: string; n: number }>(
    `SELECT task_identifier AS task, count(*)::int AS n FROM graphile_worker.jobs
     WHERE task_identifier = ANY($1::text[]) GROUP BY 1`,
    [[...DELIVERY_TASKS]],
  );
  const entrances = await db.query<DeliveryLedger["entrances"][number]>(
    `SELECT p.subject_token::text AS recipient,
       ARRAY(
         SELECT lower(u.email) FROM candidate_auth_users u
         WHERE u.person_id = p.id AND u.email_verified
         UNION
         SELECT lower(u.email) FROM staff_auth_users u
         WHERE u.person_id = p.id AND u.email_verified
       ) AS addresses,
       CASE WHEN p.phone_contact_use THEN p.phone END AS phone
     FROM persons p`,
  );
  return {
    rows: rows.rows,
    attempts: attempts.rows,
    jobs: Object.fromEntries(jobs.rows.map((job) => [job.task, job.n])),
    entrances: entrances.rows,
    mail: delivery.mail.received.map((mail) => ({ ...mail, to: [...mail.to] })),
    webhook: delivery.webhook.received.map((post) => ({ ...post })),
    sms: [...delivery.sms],
  };
}

const UNTESTED: DeliveryVerdicts = {
  "delivery-enqueued": "untested",
  "delivery-processed": "untested",
  "delivery-arrived": "untested",
};

/**
 * The one judgement of the three checks, over a ledger read before the cause, one read
 * once it has queued its deliveries, and one read after the drain (absent when the worker
 * did not answer). It never says which cause should notify whom: it holds the four
 * readings against each other, and each receipt against the recipient's own entrance.
 * The sinks and the worker are the world's, so their silence is `untested`; only ledgers
 * that disagree and a receipt at the wrong place are a `violation`.
 */
export function judgeDelivery(
  before: DeliveryLedger,
  queued: DeliveryLedger,
  after: DeliveryLedger | undefined,
): DeliveryVerdicts {
  const knownRows = new Set(before.rows.map((row) => row.id));
  const fresh = queued.rows.filter((row) => !knownRows.has(row.id));
  if (fresh.length === 0) return { ...UNTESTED };
  const knownAttempts = new Set(before.attempts.map((attempt) => attempt.id));
  const made = queued.attempts.filter((attempt) => !knownAttempts.has(attempt.id));
  // One attempt per outward row; a person webhook row has at least one, each to a
  // different endpoint URL.
  // A re-published event may add an attempt to an older row, never to no row at all.
  const rowIds = new Set(queued.rows.map((row) => row.id));
  const paired =
    fresh.every((row) => {
      const mine = made.filter(
        (attempt) => attempt.delivery === row.id && attempt.channel === row.channel,
      );
      return row.channel === "person_webhook"
        ? mine.length > 0 && new Set(mine.map((attempt) => attempt.url)).size === mine.length
        : mine.length === 1;
    }) &&
    made.every(
      (attempt) =>
        rowIds.has(attempt.delivery) &&
        queued.rows.some((row) => row.id === attempt.delivery && row.channel === attempt.channel),
    ) &&
    CHANNELS.every(
      (channel) =>
        (queued.jobs[CHANNEL_TASK[channel]] ?? 0) - (before.jobs[CHANNEL_TASK[channel]] ?? 0) ===
        made.filter((attempt) => attempt.channel === channel).length,
    );
  const enqueued: Status = paired ? "passed" : "violation";
  if (!after)
    return {
      "delivery-enqueued": enqueued,
      "delivery-processed": "untested",
      "delivery-arrived": "untested",
    };

  const now = new Map(after.attempts.map((attempt) => [attempt.id, attempt]));
  const settled =
    made.every((attempt) => (now.get(attempt.id)?.state ?? "pending") !== "pending") &&
    Object.values(after.jobs).every((count) => count === 0);
  const processed: Status = settled ? "passed" : "untested";

  // Everything this drain marked delivered, an older attempt left queued included.
  const was = new Map(before.attempts.map((attempt) => [attempt.id, attempt.state]));
  const delivered = after.attempts.filter(
    (attempt) => attempt.state === "delivered" && was.get(attempt.id) !== "delivered",
  );
  const rowOf = new Map(after.rows.map((row) => [row.id, row]));
  const entranceOf = new Map(after.entrances.map((entrance) => [entrance.recipient, entrance]));
  const recipientOf = (attempt: DeliveryLedger["attempts"][number]) =>
    entranceOf.get(rowOf.get(attempt.delivery)?.recipient ?? "");
  let wrong = false;

  const posts = after.webhook.slice(before.webhook.length);
  const hooks = delivered.filter((attempt) => attempt.channel === "person_webhook");
  for (const attempt of hooks) {
    const row = rowOf.get(attempt.delivery);
    const [post, ...more] = posts.filter((received) => received.webhookId === attempt.id);
    const target = attempt.url === null ? undefined : new URL(attempt.url);
    if (
      !post ||
      more.length > 0 ||
      !row ||
      !target ||
      attempt.owner !== row.recipient ||
      !post.signed ||
      post.deliveryId !== attempt.delivery ||
      post.kind !== row.kind ||
      post.eventKind !== row.kind ||
      post.path !== `${target.pathname}${target.search}`
    )
      wrong = true;
  }
  // A post no delivered attempt accounts for: an attempt recorded as dropped, or none at all.
  if (posts.some((post) => !hooks.some((attempt) => attempt.id === post.webhookId))) wrong = true;

  /**
   * One receipt per delivered attempt, each at an entrance of that attempt's recipient. A
   * receipt names no attempt, and people can share an entrance: a contact number is not
   * unique, and a sign-in address is unique within the candidate accounts and within the
   * staff accounts but not across the two. So a receipt is never given to the first attempt
   * it fits; the receipts are accounted for when some one-to-one pairing covers them all.
   */
  const accounted = (
    channel: Channel,
    receipts: string[],
    entrances: (entrance: DeliveryLedger["entrances"][number]) => (string | null)[],
  ) => {
    const open = delivered.filter((attempt) => attempt.channel === channel);
    if (receipts.length !== open.length) return false;
    const fits = receipts.map((receipt) =>
      open.flatMap((attempt, index) => {
        const entrance = recipientOf(attempt);
        return entrance !== undefined && entrances(entrance).includes(receipt) ? [index] : [];
      }),
    );
    // Which receipt holds each attempt; a later receipt may move an earlier one to
    // another attempt that fits it.
    const holder = new Map<number, number>();
    const place = (receipt: number, tried: Set<number>): boolean =>
      (fits[receipt] ?? []).some((index) => {
        if (tried.has(index)) return false;
        tried.add(index);
        const held = holder.get(index);
        if (held !== undefined && !place(held, tried)) return false;
        holder.set(index, receipt);
        return true;
      });
    return receipts.every((_, receipt) => place(receipt, new Set()));
  };
  const mails = after.mail.slice(before.mail.length);
  if (
    mails.some((mail) => mail.to.length !== 1) ||
    !accounted(
      "email",
      mails.map((mail) => mail.to.join(",").toLowerCase()),
      (entrance) => entrance.addresses,
    ) ||
    !accounted("sms", after.sms.slice(before.sms.length), (entrance) => [entrance.phone])
  )
    wrong = true;

  return {
    "delivery-enqueued": enqueued,
    "delivery-processed": processed,
    "delivery-arrived": wrong
      ? "violation"
      : delivered.length > 0 && processed === "passed"
        ? "passed"
        : "untested",
  };
}

/** Read what the cause queued, drain the pinned tasks once, read again, and judge. */
export async function settleDelivery(
  world: PartyWorld,
  before: DeliveryLedger,
): Promise<DeliveryVerdicts> {
  const queued = await readDeliveryLedger(world);
  if (!queued) return { ...UNTESTED };
  let after: DeliveryLedger | undefined;
  try {
    await world.owner.delivery?.drain();
    after = await readDeliveryLedger(world);
  } catch {
    // A worker that does not answer leaves the last two checks unanswered.
  }
  return judgeDelivery(before, queued, after);
}

/**
 * The same three checks around a cause no recorded operation carries, such as a scan the
 * worker runs: `cause` leaves its deliveries queued, and this drains and judges them.
 */
export async function observeDelivery(
  world: PartyWorld,
  cause: () => Promise<unknown>,
): Promise<DeliveryVerdicts> {
  const before = await readDeliveryLedger(world);
  if (!before) return { ...UNTESTED };
  await cause();
  return settleDelivery(world, before);
}

/** The queue as the end of a session reads it: the world's delivery, and its database. */
type QueuedWorld = {
  owner: {
    delivery?: unknown;
    database: { pool: { query(sql: string): Promise<{ rows: { task: string }[] }> } };
  };
};

/**
 * Every task with jobs still queued, one name per task, for a record's `untested`: the
 * tasks no delivery worker runs, and any pinned task whose delivery was left undrained.
 * An operation's `delivery-processed` says only that something stayed queued; these names
 * are where a record says which task. A read that fails is one name, never a throw: the
 * judgements are already made. The name carries the failure's SQLSTATE or Node error
 * code, both public vocabularies, and nothing of its message.
 */
export async function unprocessedJobs(world: QueuedWorld): Promise<string[]> {
  try {
    if (!world.owner.delivery) return [];
    const { rows } = await world.owner.database.pool.query(
      "SELECT DISTINCT task_identifier AS task FROM graphile_worker.jobs ORDER BY 1",
    );
    return rows.map((row) => `unprocessed-job:${row.task}`);
  } catch (error) {
    return [`unprocessed-job:unread:${failureCode(error)}`];
  }
}

function failureCode(error: unknown): string {
  try {
    const code = (error as { code?: unknown } | null)?.code;
    return typeof code === "string" && /^(?:[0-9A-Z]{5}|E[0-9A-Z_]{1,63})$/.test(code)
      ? code
      : "unknown";
  } catch {
    return "unknown";
  }
}

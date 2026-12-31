import {
  candidateAuthUsers,
  createEmailChannel,
  createPersonWebhookChannel,
  createPersonWebhookEndpoint,
  organizations,
  persons,
  publishNotification,
} from "@matchwire/db";
import { createTestDb, first, type TestDb } from "@matchwire/db/testing";
import { CANDIDATE_PROFILE_VERSION, NOTIFICATION_EVENT_VERSION } from "@matchwire/schema";
import { afterAll, beforeAll, expect, it } from "vitest";
import { startMailSink, startWebhookSink } from "./testing/quality-delivery-sinks";
import { startQualityDeliveryWorker } from "./testing/quality-delivery-process";
import { DELIVERY_TASKS, QUALITY_WEBHOOK_ORIGIN } from "./testing/quality-delivery-tasks";
import { qualityProductEnv, stopQualityProcess } from "./testing/quality-process";

let t: TestDb;
let mail: Awaited<ReturnType<typeof startMailSink>>;
let webhook: Awaited<ReturnType<typeof startWebhookSink>>;
let worker: ReturnType<typeof startQualityDeliveryWorker>;

beforeAll(async () => {
  [t, mail, webhook] = await Promise.all([createTestDb(), startMailSink(), startWebhookSink()]);
  worker = startQualityDeliveryWorker(
    t.url,
    { mailPort: mail.port, webhookPort: webhook.port },
    new AbortController().signal,
  );
  await worker.ready;
});
afterAll(async () => {
  // The worker's connections end before its clone is dropped.
  await stopQualityProcess(worker.child);
  await Promise.all([mail.close(), webhook.close()]);
  await t.drop();
});

const queued = async () =>
  (
    await t.pool.query<{ task: string; n: number }>(
      "SELECT task_identifier AS task, count(*)::int AS n FROM graphile_worker.jobs GROUP BY 1 ORDER BY 1",
    )
  ).rows;

it("drains only the named delivery tasks: the mail and the webhook reach the sinks, the rest stays queued", async () => {
  const organization = first(
    await t.db.insert(organizations).values({ name: "Quality delivery" }).returning(),
  );
  const person = first(
    await t.db
      .insert(persons)
      .values({
        name: "Quality C1",
        resume: { schemaVersion: CANDIDATE_PROFILE_VERSION, basics: { name: "Quality C1" } },
      })
      .returning(),
  );
  await t.db.insert(candidateAuthUsers).values({
    name: "Quality C1",
    email: "c1@example.invalid",
    emailVerified: true,
    personId: person.id,
  });
  const { endpoint } = await createPersonWebhookEndpoint(t.db, person.id, {
    url: `${QUALITY_WEBHOOK_ORIGIN}/c1`,
  });
  // The publishing side reads the same delivery configuration the world's backend is given.
  const env = qualityProductEnv(t.url, { mailPort: mail.port, webhookPort: webhook.port });
  const published = await publishNotification(
    t.db,
    {
      schemaVersion: NOTIFICATION_EVENT_VERSION,
      addressedTo: "candidate",
      kind: "interview_completed",
      organizationId: organization.id,
      recipientToken: person.subjectToken,
      subject: { kind: "candidacy", ref: crypto.randomUUID() },
      occurredAt: new Date(),
    },
    [createEmailChannel(() => t.db, env), createPersonWebhookChannel(() => t.db)],
  );
  expect(published.status).toBe("published");
  await t.pool.query("SELECT graphile_worker.add_job('rag:reindex_person', '{}'::json)");
  const before = [
    { task: "notifications:deliver_email", n: 1 },
    { task: "notifications:deliver_person_webhook", n: 1 },
    { task: "rag:reindex_person", n: 1 },
  ];
  expect(await queued()).toEqual(before);

  // A name outside the pinned set fails the whole request, and nothing is run.
  for (const tasks of [
    ["rag:reindex_person"],
    ["notifications:deliver_email", "agent:job_fan"],
    ["notifications:deliver_push"],
    [],
  ])
    await expect(worker.drain(tasks)).rejects.toThrow("quality delivery drain refused");
  expect(await queued()).toEqual(before);
  expect([mail.received, webhook.received]).toEqual([[], []]);

  // One task at a time: the mail goes, the webhook is still only queued.
  await worker.drain(["notifications:deliver_email"]);
  expect(await queued()).toEqual(before.slice(1));
  expect(mail.received).toEqual([
    { to: ["c1@example.invalid"], subject: expect.stringMatching(/\S/), calendar: false },
  ]);
  expect(webhook.received).toEqual([]);

  await worker.drain(DELIVERY_TASKS);
  const [attempt] = (
    await t.pool.query(
      "SELECT id, notification_delivery_id, status, attempts FROM person_webhook_deliveries WHERE endpoint_id=$1",
      [endpoint.id],
    )
  ).rows;
  expect(attempt).toMatchObject({ status: "succeeded", attempts: 1 });
  expect(webhook.received).toEqual([
    {
      path: "/c1",
      signed: true,
      webhookId: attempt.id,
      eventKind: "interview_completed",
      deliveryId: attempt.notification_delivery_id,
      kind: "interview_completed",
    },
  ]);
  expect(
    (await t.pool.query("SELECT delivered_at IS NOT NULL AS delivered FROM email_deliveries")).rows,
  ).toEqual([{ delivered: true }]);
  // The job outside the set was never fetched, and a second pass delivers nothing again.
  expect(await queued()).toEqual(before.slice(2));
  await worker.drain(DELIVERY_TASKS);
  expect([mail.received.length, webhook.received.length, worker.sms]).toEqual([1, 1, []]);
}, 60_000);

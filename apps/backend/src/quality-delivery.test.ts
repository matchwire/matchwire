import { spawn } from "node:child_process";
import net from "node:net";
import { fileURLToPath } from "node:url";
import { buildTaskList } from "@matchwire/jobs";
import { expect, it } from "vitest";
import { startMailSink, startWebhookSink } from "./testing/quality-delivery-sinks";
import { startQualityDeliveryWorker } from "./testing/quality-delivery-process";
import { DELIVERY_TASKS, QUALITY_WEBHOOK_ORIGIN } from "./testing/quality-delivery-tasks";
import { qualityProductEnv, stopQualityProcess } from "./testing/quality-process";

const CLONE = "postgresql://synthetic:synthetic@127.0.0.1:1/mw_test_guard_clone";
/** Why each other product task stays out of a delivery world's worker. */
const NOT_RUN: Record<
  string,
  "llm" | "embedding" | "connector" | "publication" | "push" | "digest" | "other-scan" | "upkeep"
> = {
  "agent:brief_revision_scan": "llm",
  "agent:candidate_assess": "other-scan",
  "agent:candidate_execute": "other-scan",
  "agent:candidate_scan": "other-scan",
  "agent:conversation_reply_draft": "llm",
  "agent:job_fan": "other-scan",
  "agent:job_fit_person_rejudge": "llm",
  "agent:job_fit_rejudge": "llm",
  "agent:job_fit_scan": "llm",
  "agent:match_note_draft": "llm",
  "agent:person_cycle": "other-scan",
  "occupation:normalize": "llm",
  "profile_import:process_source": "llm",
  "org_import:process_source": "connector",
  "verification:recheck_revocation": "connector",
  "rag:reembed_all": "embedding",
  "rag:reindex_job": "embedding",
  "rag:reindex_person": "embedding",
  "match:recompute_all": "embedding",
  "match:recompute_owner": "embedding",
  "publication:deliver": "publication",
  "publication:expiry_sweep": "publication",
  "notifications:deliver_push": "push",
  "notifications:message_digest": "digest",
  "notifications:conversion_nudge": "other-scan",
  "notifications:evaluation_reminder": "other-scan",
  "notifications:interview_debrief_reminder": "other-scan",
  "notifications:interview_result": "other-scan",
  "capture:partition_maintenance": "upkeep",
  "consent:sharing_end_sweep": "upkeep",
  "match:card_sweep": "upkeep",
  "oauth:token_purge": "upkeep",
  "occupation:sweep_unreferenced": "upkeep",
  "org:signup_purge": "upkeep",
  "person_avatar:render_display": "upkeep",
  "phone:verification_purge": "upkeep",
  "profile_import:render_thumbnail": "upkeep",
  "queue:exhausted_jobs": "upkeep",
  "scheduling:interview_slot_sweep": "upkeep",
  "sms:delete_provider_record": "upkeep",
  "storage:sweep_unnamed_files": "upkeep",
};

it("pins the delivery worker to five named tasks and accounts for every other product task", () => {
  expect([...DELIVERY_TASKS]).toEqual([
    "notifications:deliver_email",
    "notifications:deliver_person_webhook",
    "notifications:deliver_sms",
    "notifications:interview_reminder",
    "notifications:interview_slot_nudge",
  ]);
  // A task the product adds lands in neither list, and one moved into the set is in both.
  expect([...DELIVERY_TASKS, ...Object.keys(NOT_RUN)].sort()).toEqual(
    Object.keys(buildTaskList()).sort(),
  );
  expect(DELIVERY_TASKS.filter((name) => Object.hasOwn(NOT_RUN, name))).toEqual([]);
});

const connects = (port: number) =>
  new Promise<boolean>((resolve) => {
    const socket = net.connect({ port, host: "127.0.0.1" });
    socket.once("connect", () => resolve(true)).once("error", () => resolve(false));
    socket.once("close", () => socket.destroy());
  });

/** Speak SMTP by hand, one command per answer; returns every answer's code. */
const converse = (port: number, commands: string[]) =>
  new Promise<number[]>((resolve, reject) => {
    const codes: number[] = [];
    const socket = net.connect({ port, host: "127.0.0.1" });
    socket.once("error", reject).once("close", () => resolve(codes));
    socket.on("data", (chunk) => {
      codes.push(Number(chunk.toString().slice(0, 3)));
      const next = commands.shift();
      if (next === undefined) return;
      const half = Math.ceil(next.length / 2);
      socket.write(next.slice(0, half));
      setImmediate(() => socket.write(`${next.slice(half)}\r\n`));
    });
  });

it("the two sinks record who and what was addressed, and refuse connections once closed", async () => {
  const [mail, webhook] = await Promise.all([startMailSink(), startWebhookSink()]);
  try {
    // Two messages on one connection, split across writes the way a real client's arrive.
    expect(
      await converse(mail.port, [
        "EHLO quality.test",
        "MAIL FROM:<quality@example.invalid>",
        "RCPT TO:<c1@example.invalid>",
        "DATA",
        "Subject: synthetic\r\n subject\r\nContent-Type: text/calendar\r\n\r\nsynthetic body\r\n..\r\nafter a dot\r\n.",
        "RSET",
        "MAIL FROM:<quality@example.invalid>",
        "RCPT TO:<s1@example.invalid>",
        "DATA",
        "Subject: plain\r\n\r\nplain\r\n.",
        "QUIT",
      ]),
    ).toEqual([220, 250, 250, 250, 354, 250, 250, 250, 250, 354, 250, 221]);
    expect(mail.received).toEqual([
      { to: ["c1@example.invalid"], subject: "synthetic subject", calendar: true },
      { to: ["s1@example.invalid"], subject: "plain", calendar: false },
    ]);
    const posted = await fetch(`http://127.0.0.1:${webhook.port}/c1?x=1`, {
      method: "POST",
      headers: {
        "Matchwire-Signature": "t=1,v1=synthetic",
        "Matchwire-Webhook-Id": "attempt-1",
        "Matchwire-Event-Kind": "interview_cancelled",
      },
      body: JSON.stringify({ deliveryId: "delivery-1", kind: "interview_cancelled", extra: "x" }),
    });
    expect(posted.status).toBe(204);
    expect(webhook.received).toEqual([
      {
        path: "/c1?x=1",
        signed: true,
        webhookId: "attempt-1",
        eventKind: "interview_cancelled",
        deliveryId: "delivery-1",
        kind: "interview_cancelled",
      },
    ]);
    // What is kept names no body, no secret and no signature value.
    expect(JSON.stringify([mail.received, webhook.received])).not.toMatch(/synthetic body|v1=/);
  } finally {
    await Promise.all([mail.close(), webhook.close()]);
  }
  await Promise.all([mail.close(), webhook.close()]);
  expect([await connects(mail.port), await connects(webhook.port)]).toEqual([false, false]);
});

it("the worker preload opens the two sinks and one origin, and the backend preload opens neither", async () => {
  const [mail, webhook, other] = await Promise.all([
    startMailSink(),
    startWebhookSink(),
    startWebhookSink(),
  ]);
  // Asynchronous on purpose: the sinks answer from this process's own event loop.
  const probe = (env: Record<string, string>, script: string) =>
    new Promise<{ status: number | null; stderr: string }>((resolve) => {
      const child = spawn(
        process.execPath,
        [
          "--experimental-strip-types",
          "--import",
          fileURLToPath(new URL("./testing/quality-network.ts", import.meta.url)),
          "--input-type=module",
          "-e",
          `import assert from 'node:assert/strict'; import net from 'node:net'; import dgram from 'node:dgram';
         const dial=(port)=>new Promise((resolve,reject)=>{const s=net.connect({port,host:'127.0.0.1'});s.once('connect',()=>{s.destroy();resolve()}).once('error',reject)});
         ${script}`,
        ],
        { env, stdio: ["ignore", "ignore", "pipe"], timeout: 10000 },
      );
      let stderr = "";
      child.stderr.on("data", (chunk) => (stderr += chunk));
      child.once("exit", (status) => resolve({ status, stderr }));
    });
  const delivery = { mailPort: mail.port, webhookPort: webhook.port };
  try {
    const worker = await probe(
      {
        ...qualityProductEnv(CLONE, delivery),
        QUALITY_MAIL_SINK_PORT: String(mail.port),
        QUALITY_WEBHOOK_SINK_PORT: String(webhook.port),
        QUALITY_WEBHOOK_ORIGIN,
      },
      `await dial(${mail.port}); await dial(${webhook.port});
       assert.throws(()=>net.connect({port:${other.port},host:'127.0.0.1'}),/outbound connection blocked/);
       assert.throws(()=>net.connect({port:${mail.port},host:'localhost'}),/outbound connection blocked/);
       const named=[{host:'127.0.0.1',port:${mail.port}}]; named.host='127.0.0.1'; named.port=${other.port};
       assert.throws(()=>new net.Socket().connect(named),/outbound connection blocked/);
       assert.throws(()=>new net.Socket().connect(Object.assign([{host:'127.0.0.1',port:${mail.port}}],{path:'/tmp/synthetic.sock'})),/outbound connection blocked/);
       assert.equal((await fetch('${QUALITY_WEBHOOK_ORIGIN}/c1',{method:'POST',body:'{}'})).status,204);
       for (const url of ['https://hook-other.test/c1','http://hook-quality.test/c1','${QUALITY_WEBHOOK_ORIGIN}:8443/c1','http://127.0.0.1:${webhook.port}/c1','http://127.0.0.1:${other.port}/c1'])
         await assert.rejects(fetch(url,{method:'POST',body:'{}'}),/outbound fetch blocked/);
       await assert.rejects(fetch(new Request('${QUALITY_WEBHOOK_ORIGIN}/c1')),/outbound fetch blocked/);
       assert.throws(()=>dgram.createSocket('udp4')); assert.throws(()=>new dgram.Socket('udp4'));`,
    );
    expect(worker.status, worker.stderr).toBe(0);
    expect(webhook.received.map((receipt) => receipt.path)).toEqual(["/c1"]);
    expect(other.received).toEqual([]);
    // The backend of the same world shares the delivery configuration and no route to a sink.
    const backend = await probe(
      qualityProductEnv(CLONE, delivery),
      `assert.equal(process.env.MW_SMTP_URL,'smtp://127.0.0.1:${mail.port}'); assert.equal(process.env.MW_SMS_PROVIDER,'log');
       assert.throws(()=>net.connect({port:${mail.port},host:'127.0.0.1'}),/outbound connection blocked/);
       assert.throws(()=>net.connect({port:${webhook.port},host:'127.0.0.1'}),/outbound connection blocked/);
       const named=[{host:'127.0.0.1',port:1}]; named.host='127.0.0.1'; named.port=${mail.port};
       assert.throws(()=>new net.Socket().connect(named),/outbound connection blocked/);
       await assert.rejects(fetch('${QUALITY_WEBHOOK_ORIGIN}/c1'),/outbound fetch blocked/);`,
    );
    expect(backend.status, backend.stderr).toBe(0);
    const malformed: Record<string, string>[] = [
      { QUALITY_WEBHOOK_ORIGIN },
      { QUALITY_WEBHOOK_SINK_PORT: String(webhook.port) },
      { QUALITY_MAIL_SINK_PORT: "0" },
    ];
    for (const env of malformed)
      expect((await probe({ ...qualityProductEnv(CLONE), ...env }, "")).status).not.toBe(0);
    expect(qualityProductEnv(CLONE)).not.toHaveProperty("MW_SMTP_URL");
    expect(qualityProductEnv(CLONE)).not.toHaveProperty("MW_SMS_PROVIDER");
    expect(webhook.received).toHaveLength(1);
  } finally {
    await Promise.all([mail.close(), webhook.close(), other.close()]);
  }
});

it("the worker child ends itself when its parent's channel closes, and stops inside the bound", async () => {
  const delivery = { mailPort: 1, webhookPort: 2 };
  const orphan = startQualityDeliveryWorker(CLONE, delivery, new AbortController().signal);
  const stopped = startQualityDeliveryWorker(CLONE, delivery, new AbortController().signal);
  try {
    await Promise.all([orphan.ready, stopped.ready]);
    const exited = new Promise<number | null>((resolve) => orphan.child.once("exit", resolve));
    orphan.child.disconnect();
    expect(await exited).toBe(1);
    await expect(orphan.drain(["notifications:deliver_email"])).rejects.toThrow("unavailable");
    const started = Date.now();
    await stopQualityProcess(stopped.child);
    expect(Date.now() - started).toBeLessThan(3000);
    expect(stopped.child.exitCode !== null || stopped.child.signalCode !== null).toBe(true);
    expect(() => process.kill(-stopped.child.pid!, 0)).toThrow();
  } finally {
    await Promise.all([stopQualityProcess(orphan.child), stopQualityProcess(stopped.child)]);
  }
}, 60_000);

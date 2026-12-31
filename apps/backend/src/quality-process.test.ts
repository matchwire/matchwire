import { spawn, spawnSync } from "node:child_process";
import { createServer } from "node:net";
import { fileURLToPath } from "node:url";
import { expect, it, vi } from "vitest";
import {
  qualityDatabaseUrl,
  qualityProductEnv,
  stopQualityProcess,
} from "./testing/quality-process";
import { QualityResources, cleanupCause, failureReason } from "./testing/quality-resources";

it("child environment excludes provider and actor credentials; real outbound transports are denied", async () => {
  const original = process.env.ANTHROPIC_API_KEY;
  const actor = process.env.MW_ACTOR_TOKEN;
  process.env.ANTHROPIC_API_KEY = "synthetic-parent-provider";
  process.env.MW_ACTOR_TOKEN = "synthetic-parent-actor";
  const server = createServer((socket) => {
    socket.destroy();
    throw new Error("outbound reached observer");
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  try {
    const address = server.address();
    if (!address || typeof address === "string") throw new Error("observer");
    const env = qualityProductEnv(
      "postgresql://synthetic:synthetic@127.0.0.1:1/mw_test_guard_clone",
    );
    const child = spawnSync(
      process.execPath,
      [
        "--experimental-strip-types",
        "--import",
        fileURLToPath(new URL("./testing/quality-network.ts", import.meta.url)),
        "--input-type=module",
        "-e",
        `
      import assert from 'node:assert/strict'; import net from 'node:net'; import http from 'node:http'; import https from 'node:https'; import tls from 'node:tls'; import dgram from 'node:dgram';
      assert.equal(process.env.ANTHROPIC_API_KEY,undefined); assert.equal(process.env.MW_ACTOR_TOKEN,undefined);
      await assert.rejects(fetch('https://example.invalid/send'));
      await assert.rejects(fetch('http://127.0.0.1:${address.port}/notification'));
      assert.throws(()=>net.connect({port:${address.port},host:'127.0.0.1'}));
      assert.throws(()=>new net.Socket().connect(${address.port},'127.0.0.1'));
      assert.throws(()=>new net.Socket().connect({port:${address.port},host:'127.0.0.1'}));
      assert.throws(()=>tls.connect({port:${address.port},host:'127.0.0.1'}));
      assert.throws(()=>net.connect({path:'/tmp/synthetic-mail.sock'}));
      assert.throws(()=>dgram.createSocket('udp4')); assert.throws(()=>new dgram.Socket('udp4')); 
      await assert.rejects(new Promise((resolve,reject)=>{try{http.get('http://127.0.0.1:${address.port}',resolve).on('error',reject)}catch(e){reject(e)}}));
      await assert.rejects(new Promise((resolve,reject)=>{try{https.get('https://127.0.0.1:${address.port}',resolve).on('error',reject)}catch(e){reject(e)}}));
    `,
      ],
      { env, encoding: "utf8", timeout: 10000 },
    );
    expect(child.status, child.stderr).toBe(0);
  } finally {
    await new Promise<void>((resolve) => server.close(() => resolve()));
    if (original === undefined) delete process.env.ANTHROPIC_API_KEY;
    else process.env.ANTHROPIC_API_KEY = original;
    if (actor === undefined) delete process.env.MW_ACTOR_TOKEN;
    else process.env.MW_ACTOR_TOKEN = actor;
  }
});
it("settles all acquisitions in reverse and names each failed release with what it said", async () => {
  const resources = new QualityResources();
  const released: number[] = [];
  resources.add(async () => {
    released.push(1);
    throw new Error("first fault");
  }, "database");
  resources.add(async () => {
    released.push(2);
  }, "process");
  resources.add(async () => {
    released.push(3);
    throw new Error("owned fault");
  });
  expect(await resources.close()).toBe(false);
  expect(released).toEqual([3, 2, 1]);
  expect(resources.failures()).toEqual([
    { name: "unnamed", reason: "owned fault" },
    { name: "database", reason: "first fault" },
  ]);
  expect(cleanupCause(resources.failures())?.message).toBe(
    "unnamed: owned fault; database: first fault",
  );
  expect(await resources.close()).toBe(true);
  expect(released).toEqual([3, 2, 1]);
});

it("a clean close is true and remembers no failure", async () => {
  const resources = new QualityResources();
  const released: number[] = [];
  for (const n of [1, 2, 3])
    resources.add(async () => {
      released.push(n);
    }, "client");
  expect(await resources.close()).toBe(true);
  expect(released).toEqual([3, 2, 1]);
  expect(resources.failures()).toEqual([]);
  expect(cleanupCause(resources.failures())).toBeUndefined();
});

it("a failure's reason is one bounded line and carries no URL", async () => {
  const resources = new QualityResources();
  resources.add(async () => {
    throw new Error(
      "connect failed postgresql://owner:synthetic-secret@127.0.0.1:5432/mw_test_x after retry\nsecond line",
    );
  }, "database");
  resources.add(async () => {
    throw new Error("x".repeat(500));
  }, "process");
  resources.add(async () => {
    throw "not an error";
  }, "sink");
  expect(await resources.close()).toBe(false);
  expect(resources.failures()).toEqual([
    { name: "sink", reason: "non-error rejection" },
    { name: "process", reason: "x".repeat(200) },
    { name: "database", reason: "connect failed [url] after retry" },
  ]);
  expect(failureReason(new Error("see postgres://u:p@h/db and https://h/?token=t"))).toBe(
    "see [url] and [url]",
  );
});

it("reaps a stopped descendant even when its owned group leader exits first", async () => {
  const child = spawn(
    process.execPath,
    [
      "-e",
      `
    const {spawn}=require("node:child_process");
    const descendant=spawn(process.execPath,["-e","setInterval(()=>{},1000)"],{stdio:"ignore"});
    process.send({pid:descendant.pid});
    process.on("SIGTERM",()=>process.exit(0));
    setInterval(()=>{},1000);
  `,
    ],
    { detached: true, stdio: ["ignore", "ignore", "ignore", "ipc"] },
  );
  let descendant = 0;
  try {
    descendant = await new Promise<number>((resolve, reject) => {
      child.once("error", reject);
      child.once("message", (message) => resolve((message as { pid: number }).pid));
    });
    process.kill(descendant, "SIGSTOP");
    await stopQualityProcess(child);
    expect(() => process.kill(descendant, 0)).toThrow();
    expect(() => process.kill(-child.pid!, 0)).toThrow();
  } finally {
    await stopQualityProcess(child);
  }
});

it.each([true, false])(
  "requires actual group absence after a signal denial (exited=%s)",
  async (allowExit) => {
    const child = spawn(
      process.execPath,
      [
        "-e",
        `
    const {spawn}=require("node:child_process");
    const descendant=spawn(process.execPath,["-e","setInterval(()=>{},1000)"],{stdio:"ignore"});
    process.send({pid:descendant.pid});
    process.on("SIGTERM",()=>process.exit(0));
    setInterval(()=>{},1000);
  `,
      ],
      { detached: true, stdio: ["ignore", "ignore", "ignore", "ipc"] },
    );
    const kill = process.kill.bind(process);
    let spy: ReturnType<typeof vi.spyOn> | undefined;
    try {
      const descendant = await new Promise<number>((resolve) =>
        child.once("message", (m) => resolve((m as { pid: number }).pid)),
      );
      kill(descendant, "SIGSTOP");
      const exited = new Promise<void>((resolve) => child.once("exit", () => resolve()));
      kill(child.pid!, "SIGTERM");
      await exited;
      spy = vi.spyOn(process, "kill").mockImplementation((pid, signal) => {
        if (pid === -child.pid! && signal === "SIGKILL") {
          if (allowExit) kill(pid, signal);
          throw Object.assign(new Error("synthetic signal denial"), { code: "EPERM" });
        }
        return kill(pid, signal);
      });
      if (allowExit) {
        await stopQualityProcess(child);
        expect(() => kill(-child.pid!, 0)).toThrow();
      } else {
        await expect(stopQualityProcess(child)).rejects.toThrow("group did not exit");
        expect(kill(descendant, 0)).toBe(true);
      }
    } finally {
      spy?.mockRestore();
      try {
        kill(-child.pid!, "SIGKILL");
      } catch {
        /* already absent */
      }
      await stopQualityProcess(child);
    }
  },
);

it("normalizes the CI loopback spelling while retaining host and owned-clone boundaries", () => {
  const local = "postgresql://synthetic:synthetic@localhost:5432/mw_test_ci_clone";
  expect(qualityProductEnv(local).DATABASE_URL).toBe(local.replace("localhost", "127.0.0.1"));
  expect(qualityDatabaseUrl("postgresql://synthetic@localhost:5432/matchwire").hostname).toBe(
    "127.0.0.1",
  );
  for (const host of ["database.example.invalid", "localhost.example.invalid", "192.0.2.1"]) {
    expect(() => qualityDatabaseUrl(local.replace("localhost", host))).toThrow(
      "local database required",
    );
  }
  expect(() => qualityProductEnv(local.replace("mw_test_ci_clone", "matchwire"))).toThrow(
    "owned local clone",
  );
});

import assert from "node:assert/strict";
import { spawn, type ChildProcess } from "node:child_process";
import { readFileSync } from "node:fs";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { request } from "node:http";
import { connect } from "node:net";
import { setTimeout as delay } from "node:timers/promises";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import {
  LISTENING_MS,
  LOOPBACK_SERVER_ARGS,
  listeningOrigin,
  spawnTestServer,
  withoutLateStartupLine,
} from "./test-server.mts";

function alive(pid: number) {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ESRCH") return false;
    throw error;
  }
}
async function until(predicate: () => Promise<boolean> | boolean) {
  const deadline = Date.now() + 10_000;
  while (!(await predicate())) {
    assert.ok(Date.now() < deadline, "owned fixture did not settle");
    await delay(20);
  }
}
function joinChild(child: ChildProcess) {
  return new Promise<{ code: number | null; signal: NodeJS.Signals | null }>((resolve, reject) => {
    child.once("error", reject);
    child.once("exit", (code, signal) => resolve({ code, signal }));
  });
}
const helper = new URL("./test-server.mts", import.meta.url).href;
// Both fixture scripts publish a record by renaming a finished file into
// place. `writeFileSync` on the final name truncates before it writes, and a
// reader in between (a poll here, the worker's existence gate) would find a
// record that exists and is not whole.
const publishSource = `
import { renameSync, writeFileSync } from 'node:fs';
function publish(path, record) {
 writeFileSync(path + '.partial', JSON.stringify(record));
 renameSync(path + '.partial', path);
}
`;
const serverSource = `${publishSource}
import { spawn } from 'node:child_process';
const child = spawn(process.execPath, ['-e', 'setInterval(()=>{},1000)'], {stdio:'ignore'});
child.once('spawn',()=>{
 publish(process.argv[2],{server:process.pid,descendant:child.pid});
 if(process.argv[3]==='exit') { child.unref(); process.exit(0); }
});
setInterval(()=>{},1000);
`;

for (const phase of ["setup", "test"]) {
  for (const signal of ["SIGINT", "SIGTERM"] as const) {
    for (const target of ["owner", "runner-group"]) {
      test(`${signal} during ${phase} via ${target} reaps only the owned group`, async () => {
        await exercise({ phase, signal, target });
      });
    }
  }
}
for (const mode of ["success", "assertion", "readiness", "leader-exit", "race"]) {
  test(`${mode} preserves outcome and reaps descendants`, async () => {
    await exercise({ mode });
  });
}

// The server chose its port (`--port 0`) and the printed line is the only
// place the number exists: the reader takes it in pieces, keeps the pipe
// draining afterwards, and fails with the output when the server exits first.
test("listeningOrigin reads the printed origin in pieces and keeps draining", async () => {
  const owned = spawnTestServer(
    process.execPath,
    [
      "-e",
      `process.stdout.write("[docs] listen");
      setTimeout(() => {
        process.stdout.write("ing on http://127.0.0.1:4321\\n");
        process.stdout.write("x".repeat(1 << 20), () => process.exit(0));
      }, 20);`,
    ],
    {},
  );
  try {
    await owned.spawned;
    const gone = joinChild(owned.child);
    assert.equal(await listeningOrigin(owned.child, () => ""), "http://127.0.0.1:4321");
    assert.deepEqual(await gone, { code: 0, signal: null });
  } finally {
    await owned.stop();
  }
});

test("listeningOrigin rejects with the output when the server exits first", async () => {
  const owned = spawnTestServer(
    process.execPath,
    ["-e", `console.error("no build"); process.exit(3);`],
    {},
  );
  try {
    await owned.spawned;
    let output = "";
    owned.child.stderr?.on("data", (chunk: Buffer) => {
      output += String(chunk);
    });
    await assert.rejects(
      listeningOrigin(owned.child, () => output),
      /exited \(code 3\) before listening\n[\s\S]*no build/,
    );
  } finally {
    await owned.stop();
  }
});

// A server that binds, prints the line and then answers as its one argument
// says: nothing at all (`mute`), a head and part of a body (`partial`), or a
// byte every 100 ms for two and a half seconds (`drip`).
const answeringSource = `
const mode = process.argv[1];
const server = require("node:net").createServer((socket) => {
  socket.on("error", () => {});
  if (mode === "partial") socket.write("HTTP/1.1 200 OK\\r\\nContent-Length: 10\\r\\n\\r\\nabc");
  if (mode !== "drip") return;
  let sent = 0;
  const timer = setInterval(() => {
    socket.write("x");
    if (++sent < 25) return;
    clearInterval(timer);
    socket.end();
  }, 100);
});
server.listen(0, "127.0.0.1", () =>
  console.log("[docs] listening on http://127.0.0.1:" + server.address().port),
);
`;
async function answering(mode: "mute" | "partial" | "drip") {
  const owned = spawnTestServer(process.execPath, ["-e", answeringSource, mode], {});
  try {
    await owned.spawned;
    const port = Number(new URL(await listeningOrigin(owned.child, () => "")).port);
    return { ...owned, port };
  } catch (error) {
    await owned.stop();
    throw error;
  }
}
/** The server was killed, and is gone before the fixture's own wait runs out. */
async function ended(child: ChildProcess) {
  await until(() => child.exitCode !== null || child.signalCode !== null);
  assert.deepEqual([child.exitCode, child.signalCode], [null, "SIGKILL"]);
}
/** What a raw socket to `port` ends with: the bytes it was sent, or the error it was destroyed with. */
function socketEnd(port: number, bound: (socket: ReturnType<typeof connect>) => unknown) {
  return new Promise<{ received: string; error?: Error }>((resolve) => {
    const socket = connect({ port, host: "127.0.0.1" });
    bound(socket);
    let received = "";
    let failure: Error | undefined;
    socket.on("data", (chunk: Buffer) => {
      received += String(chunk);
    });
    socket.once("error", (error) => {
      failure = error;
    });
    socket.once("close", () => resolve({ received, error: failure }));
    socket.write("GET /held HTTP/1.1\r\nConnection: close\r\n\r\n");
  });
}

// The wait on an answer has its own end: silence past the limit fails the
// request with what was asked and how long it was waited for, and ends the
// server, so nothing is left to keep the next request waiting. The port it
// gave back is not asked again: another checkout's server may hold it by then.
test("a request the server never answers fails naming it, and the server is ended", async () => {
  const owned = await answering("mute");
  try {
    const started = Date.now();
    const { received, error } = await socketEnd(owned.port, (socket) =>
      owned.answerWithin(socket, "GET", "/held", 200),
    );
    assert.equal(received, "");
    assert.equal(
      error?.message,
      "Docs test server sent nothing for 0.2s to GET /held; the server was ended",
    );
    assert.ok(Date.now() - started >= 200, "failed before the limit");
    await ended(owned.child);
  } finally {
    await owned.stop();
  }
});

for (const mode of ["mute", "partial"] as const) {
  test(`a request through node:http to a ${mode} server fails the same way`, async () => {
    const owned = await answering(mode);
    try {
      const error = await new Promise<Error>((resolve, reject) => {
        const sent = request({ host: "127.0.0.1", port: owned.port, path: "/held" }, (response) => {
          response.resume();
          response.once("error", resolve);
          response.once("end", () => reject(new Error("the answer ended")));
        });
        sent.once("error", resolve);
        owned.answerWithin(sent, "GET", "/held", 200).end();
      });
      assert.equal(
        error.message,
        "Docs test server sent nothing for 0.2s to GET /held; the server was ended",
      );
      await ended(owned.child);
    } finally {
      await owned.stop();
    }
  });
}

// Twenty-five bytes, one every 100 ms, under a two-second limit: the whole
// answer outlasts the limit and no gap comes near it.
test("an answer that keeps arriving is not failed for taking longer than the limit", async () => {
  const owned = await answering("drip");
  try {
    const started = Date.now();
    const { received, error } = await socketEnd(owned.port, (socket) =>
      owned.answerWithin(socket, "GET", "/held", 2_000),
    );
    assert.equal(error, undefined);
    assert.equal(received, "x".repeat(25));
    assert.ok(Date.now() - started > 2_000, "the answer ended inside the limit");
    assert.equal(owned.child.exitCode ?? owned.child.signalCode, null, "the server was ended");
  } finally {
    await owned.stop();
  }
});

test("listeningOrigin rejects with the output when a living server never prints the line", async () => {
  const owned = spawnTestServer(
    process.execPath,
    ["-e", `console.log("preparing"); setInterval(() => {}, 1000);`],
    {},
  );
  try {
    await owned.spawned;
    let output = "";
    owned.child.stdout?.on("data", (chunk: Buffer) => {
      output += String(chunk);
    });
    await until(() => output === "preparing\n");
    await assert.rejects(
      listeningOrigin(owned.child, () => output, 200),
      {
        message: "Docs test server printed no listening line in 0.2s\npreparing\n",
      },
    );
    assert.equal(owned.child.exitCode ?? owned.child.signalCode, null, "left to the caller's stop");
  } finally {
    await owned.stop();
  }
});

async function exercise({
  phase = "test",
  signal = "SIGTERM",
  target = "owner",
  mode = "interrupt",
}: {
  phase?: string;
  signal?: NodeJS.Signals;
  target?: string;
  mode?: string;
}) {
  const root = await mkdtemp(join(tmpdir(), "docs-lifecycle-"));
  const server = join(root, "server.mts"),
    record = join(root, "processes.json");
  const ready = join(root, "ready.json"),
    worker = join(root, "worker.test.mts");
  const witness = spawn(process.execPath, ["-e", "setInterval(()=>{},1000)"], { stdio: "ignore" });
  const witnessJoined = joinChild(witness);
  let runner: ChildProcess | undefined;
  let joined: ReturnType<typeof joinChild> | undefined;
  let pids: { server: number; descendant: number } | undefined;
  // A package-wide interrupt can terminate this outer test worker too.
  // Only identities from this fixture's private record/group are eligible.
  function reap() {
    try {
      pids ??= JSON.parse(readFileSync(record, "utf8"));
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
    }
    for (const pid of [
      pids?.server ? -pids.server : undefined,
      runner?.pid ? -runner.pid : undefined,
      witness.pid,
    ]) {
      if (pid === undefined) continue;
      try {
        process.kill(pid, pid === -Number(runner?.pid) ? "SIGTERM" : "SIGKILL");
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== "ESRCH") throw error;
      }
    }
  }
  function interrupted(signal: NodeJS.Signals) {
    reap();
    process.exit(signal === "SIGINT" ? 130 : 143);
  }
  process.on("exit", reap);
  process.on("SIGINT", interrupted);
  process.on("SIGTERM", interrupted);
  try {
    await writeFile(server, serverSource);
    await writeFile(
      worker,
      `${publishSource}
import assert from 'node:assert/strict';
import { before,after,test } from 'node:test';
import { existsSync } from 'node:fs';
import { setTimeout as delay } from 'node:timers/promises';
import { spawnTestServer } from ${JSON.stringify(helper)};
const counts = ['exit','SIGINT','SIGTERM'].map(s=>process.listenerCount(s));
let owned;
async function hold(){ publish(${JSON.stringify(ready)},{owner:process.pid,parent:process.ppid}); await new Promise(()=>{}); }
before(async()=>{
 owned=spawnTestServer(process.execPath,['--experimental-strip-types',${JSON.stringify(server)},${JSON.stringify(record)},${JSON.stringify(mode === "leader-exit" ? "exit" : "")}],{});
 await owned.spawned;
 while(!existsSync(${JSON.stringify(record)})) await delay(10);
 if(${JSON.stringify(mode)}==='readiness') throw new Error('readiness failure');
 if(${JSON.stringify(mode)}==='interrupt' && ${JSON.stringify(phase)}==='setup') await hold();
});
after(async()=>{
 await Promise.all([owned.stop(),owned.stop()]);
 assert.deepEqual(['exit','SIGINT','SIGTERM'].map(s=>process.listenerCount(s)),counts);
});
test('fixture',async()=>{
 if(${JSON.stringify(mode)}==='interrupt') await hold();
 if(${JSON.stringify(mode)}==='assertion') assert.fail('assertion failure');
 if(${JSON.stringify(mode)}==='leader-exit') {
  if(owned.child.exitCode===null) await new Promise(r=>owned.child.once('exit',r));
 }
 if(${JSON.stringify(mode)}==='race') { const stopping=owned.stop(); process.kill(process.pid,'SIGTERM'); await stopping; }
});
`,
    );
    runner = spawn(process.execPath, ["--experimental-strip-types", "--test", worker], {
      detached: true,
      env: { ...process.env, NODE_TEST_CONTEXT: undefined },
      stdio: ["ignore", "pipe", "pipe"],
    });
    let output = "";
    runner.stdout?.on("data", (chunk) => {
      output += chunk;
    });
    runner.stderr?.on("data", (chunk) => {
      output += chunk;
    });
    joined = joinChild(runner);
    await until(async () => {
      try {
        pids = JSON.parse(await readFile(record, "utf8"));
        return true;
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code === "ENOENT") return false;
        throw error;
      }
    });
    assert.ok(pids);
    if (mode === "interrupt") {
      let owner = 0;
      await until(async () => {
        try {
          owner = JSON.parse(await readFile(ready, "utf8")).owner;
          return true;
        } catch (error) {
          if ((error as NodeJS.ErrnoException).code === "ENOENT") return false;
          throw error;
        }
      });
      assert.ok(runner.pid && owner !== runner.pid);
      process.kill(target === "owner" ? owner : -runner.pid, signal);
    }
    let timeout: ReturnType<typeof setTimeout> | undefined;
    const result = await Promise.race([
      joined,
      new Promise<never>((_, reject) => {
        timeout = setTimeout(() => reject(new Error(`runner timed out: ${output}`)), 10_000);
      }),
    ]).finally(() => clearTimeout(timeout));
    if (["success", "leader-exit"].includes(mode)) assert.equal(result.code, 0, output);
    else assert.notEqual(result.code, 0, output);
    const ownedPids = pids;
    await until(() => !alive(ownedPids.server) && !alive(ownedPids.descendant));
    assert.ok(witness.pid && alive(witness.pid), "independent fixture was killed");
  } finally {
    if (pids && alive(pids.server)) process.kill(-pids.server, "SIGKILL");
    if (pids && alive(pids.descendant)) process.kill(pids.descendant, "SIGKILL");
    if (runner?.pid && alive(runner.pid)) process.kill(-runner.pid, "SIGKILL");
    await joined;
    if (pids) {
      const ownedPids = pids;
      await until(() => !alive(ownedPids.server) && !alive(ownedPids.descendant));
    }
    witness.kill("SIGKILL");
    await witnessJoined;
    process.off("exit", reap);
    process.off("SIGINT", interrupted);
    process.off("SIGTERM", interrupted);
    await rm(root, { recursive: true, force: true });
  }
}

// The parent cannot reap while its loop is blocked, so a server that ended by
// itself stays in its group, unreaped and alone: the state macOS answers a
// group kill for with EPERM. A child slower than the wait is killed alive
// instead, which leaves that answer unvisited and is never a false failure.
test("stop settles for a server that ended and is not yet reaped", async () => {
  const owned = spawnTestServer(process.execPath, ["-e", ""], {});
  try {
    await owned.spawned;
    Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 1_000);
  } finally {
    await owned.stop();
  }
});

test("spawn failure and repeated teardown leave no lifecycle listeners", async () => {
  const root = await mkdtemp(join(tmpdir(), "docs-spawn-"));
  const counts = ["exit", "SIGINT", "SIGTERM"].map((s) => process.listenerCount(s));
  try {
    const owned = spawnTestServer(join(root, "missing"), [], {});
    await assert.rejects(owned.spawned, { code: "ENOENT" });
    await Promise.all([owned.stop(), owned.stop()]);
    assert.deepEqual(
      ["exit", "SIGINT", "SIGTERM"].map((s) => process.listenerCount(s)),
      counts,
    );
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

// The line the start writes late is taken out of both sides of a comparison
// of the server's stdout. Taken: the first line that is that line and nothing
// else. Left: every byte around it, a second such line, and whatever only
// resembles it.
const LATE = "[MDX] generated files in 143.20841700000005ms\n";
const LISTENING_LINE = "[docs] listening on http://127.0.0.1:4321\n";

test("stdout that holds no late startup line is returned as it is", () => {
  for (const stdout of [
    "",
    LISTENING_LINE,
    `   ✓ Running next.config.mjs took 12ms\n${LISTENING_LINE}`,
  ])
    assert.equal(withoutLateStartupLine(stdout), stdout);
});

test("the late startup line is taken out wherever it fell, and nothing else is", () => {
  const config = "   ✓ Running next.config.mjs took 12ms\n";
  const written = "GET /docs 200\n";
  for (const [before, after] of [
    ["", ""],
    [config, LISTENING_LINE],
    [config + LISTENING_LINE, ""],
    [config + LISTENING_LINE, written],
    ["", config + LISTENING_LINE + written],
  ] as const)
    assert.equal(withoutLateStartupLine(before + LATE + after), before + after);
  assert.equal(withoutLateStartupLine("[MDX] generated files in 7ms\n"), "");
});

test("only the first late startup line is taken: a second one stays", () => {
  const second = "[MDX] generated files in 1.5ms\n";
  assert.equal(withoutLateStartupLine(LATE + second), second);
  assert.equal(withoutLateStartupLine(LATE + LISTENING_LINE + LATE), LISTENING_LINE + LATE);
  assert.equal(
    withoutLateStartupLine(`${LISTENING_LINE}${LATE}GET /docs 200\n${second}${second}`),
    `${LISTENING_LINE}GET /docs 200\n${second}${second}`,
  );
});

test("a line that only resembles the late startup line stays", () => {
  for (const stdout of [
    // Something before it on its line, or after it.
    ` ${LATE}`,
    `info [MDX] generated files in 143.2ms\n`,
    "[MDX] generated files in 143.2ms \n",
    "[MDX] generated files in 143.2ms and more\n",
    // The plugin's line for a named workspace.
    "[MDX: docs] generated files in 143.2ms\n",
    // No number where the number goes.
    "[MDX] generated files in ms\n",
    "[MDX] generated files in NaNms\n",
    "[MDX] generated files in 1.ms\n",
    "[MDX] generated files in .5ms\n",
    "[MDX] generated files in 1.2.3ms\n",
    "[MDX] generated files in -1ms\n",
    // Not ended: the rest of the line may still arrive.
    "[MDX] generated files in 143.2ms",
    `${LISTENING_LINE}[MDX] generated files in 143`,
    // Another spelling.
    "[mdx] generated files in 143.2ms\n",
    "[MDX] generated files in 143.2s\n",
  ])
    assert.equal(withoutLateStartupLine(stdout), stdout, JSON.stringify(stdout));
});

// What is taken out is a line the real start writes: the server over the
// build writes it by itself, with no request asked, and there is one when it
// lands — a second one later is not waited for. Were the plugin to
// spell it another way or stop writing it, the wait here would end with what
// the server did write. The plugin's own variable keeps a process that holds
// it from writing the line at all, so this one server is started without it.
test("the real server's start writes the late startup line", async () => {
  const docsRoot = join(dirname(fileURLToPath(import.meta.url)), "..");
  const env: NodeJS.ProcessEnv = { ...process.env, NEXT_TELEMETRY_DISABLED: "1" };
  delete env._FUMADOCS_MDX;
  delete env.RAILWAY_ENVIRONMENT_NAME;
  delete env.MW_DOCS_INDEXNOW_KEY;
  const owned = spawnTestServer(
    process.execPath,
    ["--experimental-strip-types", join(docsRoot, "server.mts"), ...LOOPBACK_SERVER_ARGS],
    { cwd: docsRoot, env },
  );
  try {
    await owned.spawned;
    let stdout = "";
    let stderr = "";
    owned.child.stderr?.on("data", (chunk: Buffer) => {
      stderr += String(chunk);
    });
    await new Promise<void>((resolve, reject) => {
      const timeout = setTimeout(() => {
        reject(
          new Error(
            `Docs test server wrote no late startup line in ${LISTENING_MS / 1_000}s\n${stdout}${stderr}`,
          ),
        );
      }, LISTENING_MS);
      owned.child.stdout?.on("data", (chunk: Buffer) => {
        stdout += String(chunk);
        if (withoutLateStartupLine(stdout) === stdout) return;
        clearTimeout(timeout);
        resolve();
      });
      owned.child.once("exit", (code) => {
        clearTimeout(timeout);
        reject(
          new Error(
            `Docs test server exited (code ${code}) before its late startup line\n${stdout}${stderr}`,
          ),
        );
      });
    });
    // Read another way than the helper reads it: by how the line begins.
    const lines = stdout.split("\n");
    const late = lines.filter((line) => line.startsWith("[MDX] generated files in "));
    assert.equal(late.length, 1, stdout);
    assert.equal(
      withoutLateStartupLine(stdout),
      lines.filter((line) => line !== late[0]).join("\n"),
    );
  } finally {
    await owned.stop();
  }
});

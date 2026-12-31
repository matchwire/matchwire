import assert from "node:assert/strict";
import type { ChildProcess } from "node:child_process";
import { once } from "node:events";
import { type AddressInfo, createServer } from "node:net";
import { dirname, join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { spawnTestServer } from "./test-server.mts";

const DOCS_ROOT = join(dirname(fileURLToPath(import.meta.url)), "..");

// The test holds the port itself until the server is gone, so the number is
// never one another process could take and the server's bind is refused on
// every platform.
async function onHeldPort(
  observe: (server: ChildProcess, port: number) => Promise<void>,
  args: string[] = [],
) {
  const holder = createServer();
  holder.listen(0, "127.0.0.1");
  await once(holder, "listening");
  const { port } = holder.address() as AddressInfo;
  const owned = spawnTestServer(
    process.execPath,
    [
      "--experimental-strip-types",
      join(DOCS_ROOT, "server.mts"),
      "--hostname",
      "127.0.0.1",
      "--port",
      String(port),
      ...args,
    ],
    { cwd: DOCS_ROOT, env: { ...process.env, NEXT_TELEMETRY_DISABLED: "1" } },
  );
  try {
    await owned.spawned;
    await observe(owned.child, port);
  } finally {
    try {
      await owned.stop();
    } finally {
      holder.close();
      await once(holder, "close");
    }
  }
}

// A port this test holds, for the length of `use`.
async function withHeldPort<T>(use: (port: number) => Promise<T>) {
  const holder = createServer();
  holder.listen(0, "127.0.0.1");
  await once(holder, "listening");
  try {
    return await use((holder.address() as AddressInfo).port);
  } finally {
    holder.close();
    await once(holder, "close");
  }
}

// The server's own line names the port it asked for, so a taken port tells
// which of the three sources it read.
async function refusedPort(args: string[], env: { MW_DOCS_PORT?: string; PORT: string }) {
  // The caller's own MW_DOCS_PORT (a shell started by `just dev`) is dropped,
  // so a case that names none runs with none.
  const { MW_DOCS_PORT: _inherited, ...inherited } = process.env;
  const owned = spawnTestServer(
    process.execPath,
    [
      "--experimental-strip-types",
      join(DOCS_ROOT, "server.mts"),
      "--hostname",
      "127.0.0.1",
      ...args,
    ],
    { cwd: DOCS_ROOT, env: { ...inherited, NEXT_TELEMETRY_DISABLED: "1", ...env } },
  );
  try {
    await owned.spawned;
    let stderr = "";
    owned.child.stderr?.on("data", (chunk: Buffer) => {
      stderr += String(chunk);
    });
    owned.child.stdout?.resume();
    assert.deepEqual(await ended(owned.child), { code: 1, signal: null }, stderr);
    const own = stderr.split("\n").filter((line) => line.startsWith("[docs]"));
    assert.equal(own.length, 1, stderr);
    return Number(
      /^\[docs\] cannot listen on http:\/\/127\.0\.0\.1:(\d+): /.exec(own[0] as string)?.[1],
    );
  } finally {
    await owned.stop();
  }
}

async function ended(server: ChildProcess) {
  const [code, signal] = await once(server, "close", { signal: AbortSignal.timeout(120_000) });
  return { code, signal };
}

test("a port already taken ends the server with exit code 1 and one line naming it", async () => {
  await onHeldPort(async (server, port) => {
    let stdout = "";
    let stderr = "";
    server.stdout?.on("data", (chunk: Buffer) => {
      stdout += String(chunk);
    });
    server.stderr?.on("data", (chunk: Buffer) => {
      stderr += String(chunk);
    });
    assert.deepEqual(await ended(server), { code: 1, signal: null }, stderr);
    // One line of its own, and the error named once in everything written:
    // no second line, no dump of the error beside it, no second report of it.
    const own = stderr.split("\n").filter((line) => line.startsWith("[docs]"));
    assert.equal(own.length, 1, stderr);
    assert.match(
      own[0] as string,
      new RegExp(`^\\[docs\\] cannot listen on http://127\\.0\\.0\\.1:${port}: .*EADDRINUSE`),
    );
    assert.equal(stderr.match(/EADDRINUSE/g)?.length, 1, stderr);
    assert.doesNotMatch(stdout, /\[docs\] listening on/);
  });
});

// Nobody reads the line here, so it cannot be delivered; the exit code is
// still owed.
test("a port already taken ends the server with exit code 1 when its stderr is gone", async () => {
  await onHeldPort(async (server) => {
    server.stderr?.destroy();
    server.stdout?.resume();
    assert.deepEqual(await ended(server), { code: 1, signal: null });
  });
});

// The development server asks for its port before it loads Next, so a taken
// one ends it while nothing of Next's is there to close. Nothing on stdout is
// how that order shows: Next and the MDX watcher both write there once they
// start, and a server that ended after them would stay for as long as the
// watcher takes to close.
test("a port already taken ends the development server before Next or the MDX watcher starts", async () => {
  await onHeldPort(
    async (server, port) => {
      let stdout = "";
      let stderr = "";
      server.stdout?.on("data", (chunk: Buffer) => {
        stdout += String(chunk);
      });
      server.stderr?.on("data", (chunk: Buffer) => {
        stderr += String(chunk);
      });
      assert.deepEqual(await ended(server), { code: 1, signal: null }, stderr);
      const own = stderr.split("\n").filter((line) => line.startsWith("[docs]"));
      assert.equal(own.length, 1, stderr);
      assert.match(
        own[0] as string,
        new RegExp(`^\\[docs\\] cannot listen on http://127\\.0\\.0\\.1:${port}: .*EADDRINUSE`),
      );
      assert.equal(stdout, "");
    },
    ["--dev"],
  );
});

// `just dev` names the checkout's docs port in MW_DOCS_PORT, beside servers
// that read PORT; a flag on the command line still wins over both.
test("the port is read from --port, then MW_DOCS_PORT, then PORT", async () => {
  await withHeldPort((flagPort) =>
    withHeldPort((namedPort) =>
      withHeldPort(async (genericPort) => {
        const env = { MW_DOCS_PORT: String(namedPort), PORT: String(genericPort) };
        assert.equal(await refusedPort(["--port", String(flagPort)], env), flagPort);
        assert.equal(await refusedPort([], env), namedPort);
        assert.equal(await refusedPort([], { PORT: String(genericPort) }), genericPort);
      }),
    ),
  );
});

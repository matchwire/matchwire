import { type ChildProcess, spawn } from "node:child_process";
import { describe, expect, it } from "vitest";
import { listeningOrigin, waitForReady } from "./production-server";

/**
 * The parent never chooses the child's port: the child binds `127.0.0.1:0`
 * and prints the origin it bound, and the parent reads that line
 * (docs/decisions/0178, the second rule of its loopback addendum). These pin the
 * reader against a stand-in child; the real `server.ts` under `PORT=0` is
 * what the production integration tests boot.
 */

const LISTENER = `
const server = require("node:http").createServer((_, res) => res.end("ok"));
server.listen(0, "127.0.0.1", () => {
  process.stdout.write("[web] listening on http://127.0.0.1:" + server.address().port + "\\n");
});`;

function child(script: string): ChildProcess {
  return spawn(process.execPath, ["-e", script], { stdio: ["ignore", "pipe", "pipe"] });
}

describe("the child reports the port it bound", () => {
  it("waitForReady returns the origin the child printed, once it answers there", async () => {
    const server = child(LISTENER);
    try {
      const origin = await waitForReady(server, 10_000);
      expect(origin).toMatch(/^http:\/\/127\.0\.0\.1:\d+$/);
      const response = await fetch(`${origin}/`);
      expect(await response.text()).toBe("ok");
    } finally {
      server.kill("SIGKILL");
    }
  });

  it("listeningOrigin reads a line split across chunks and keeps the stream draining", async () => {
    // After the line the child writes far more than a pipe buffers, then
    // exits: a reader that stopped consuming would leave it blocked.
    const server = child(`
process.stdout.write("[web] listen");
setTimeout(() => {
  process.stdout.write("ing on http://127.0.0.1:4321\\n");
  process.stdout.write("x".repeat(1 << 20), () => process.exit(0));
}, 20);`);
    const gone = new Promise<number | null>((resolve) => server.once("exit", resolve));
    expect(await listeningOrigin(server)).toBe("http://127.0.0.1:4321");
    expect(await gone).toBe(0);
  });

  it("waitForReady fails with the child's stderr when it exits before listening", async () => {
    const server = child(`console.error("no database"); process.exit(1);`);
    await expect(waitForReady(server, 10_000)).rejects.toThrow(
      /exited early \(code 1\)[\s\S]*no database/,
    );
  });
});

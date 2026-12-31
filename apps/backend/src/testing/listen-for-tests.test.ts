import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import type { Socket } from "node:net";
import { describe, expect, it } from "vitest";
import { listenForTests } from "./listen-for-tests";

/**
 * The mechanism pin for `listenForTests`: after one request has been answered
 * and read, the server has armed no timer on the socket, so no later
 * synchronous stretch can let a timer destroy a socket that already holds the
 * client's next request. The control is a plain `http.createServer` listened
 * the ordinary way, which arms Node's default keep-alive timer.
 */

/** One request, fully read, then one loop turn so the server's finish handler has run. */
async function oneRequest(server: Server, base: string) {
  const connection = new Promise<Socket>((resolve) => server.once("connection", resolve));
  const response = await fetch(`${base}/`);
  const text = await response.text();
  await new Promise<void>((resolve) => setImmediate(resolve));
  return { socket: await connection, headers: response.headers, text };
}

function closeWithin(server: Server, ms: number) {
  return new Promise<"closed" | "hung">((resolve) => {
    const timer = setTimeout(() => resolve("hung"), ms);
    server.close(() => {
      clearTimeout(timer);
      resolve("closed");
    });
  });
}

describe("listenForTests", () => {
  it("answers over a keep-alive connection and arms no timer on the idle socket", async () => {
    const { server, base } = await listenForTests(createServer((_, res) => res.end("ok")));
    try {
      const { socket, headers, text } = await oneRequest(server, base);
      expect(text).toBe("ok");
      expect(headers.get("connection")).toBe("keep-alive");
      expect(headers.get("keep-alive")).toBeNull();
      expect(socket.timeout).toBeUndefined();
      expect(socket.destroyed).toBe(false);
    } finally {
      expect(await closeWithin(server, 5_000)).toBe("closed");
    }
  });

  it("control: the ordinary listen arms Node's keep-alive timer and advertises it", async () => {
    const server = createServer((_, res) => res.end("ok")).listen(0, "127.0.0.1");
    await new Promise<void>((resolve) => server.once("listening", resolve));
    const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
    try {
      const { socket, headers } = await oneRequest(server, base);
      expect(headers.get("keep-alive")).toMatch(/^timeout=\d+$/);
      expect(socket.timeout).toBeGreaterThan(0);
    } finally {
      expect(await closeWithin(server, 5_000)).toBe("closed");
    }
  });

  it("close() ends an idle pooled socket without waiting on it", async () => {
    const { server, base } = await listenForTests(createServer((_, res) => res.end("ok")));
    const { socket } = await oneRequest(server, base);
    expect(await closeWithin(server, 5_000)).toBe("closed");
    expect(socket.destroyed).toBe(true);
  });
});

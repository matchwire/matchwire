import { once } from "node:events";
import { readFileSync } from "node:fs";
import type { Server } from "node:http";
import { type AddressInfo, connect } from "node:net";
import express from "express";
import { afterEach, describe, expect, it } from "vitest";
import { hidesRootTextFile, rootTextFileAsSpelled } from "./server-root-text-file.ts";

const KEY = "indexnow-key-for-tests-0001";

/** Request targets the URL parser resolves to `/<KEY>.txt` without their spelling it. */
const HIDDEN = [
  `/./${KEY}.txt`,
  `/a/../${KEY}.txt`,
  `/%2e/${KEY}.txt`,
  `/a/%2e%2e/${KEY}.txt`,
  `/org/invite/x/../../../${KEY}.txt`,
  `/.\\${KEY}.txt`,
  `/x\\..\\${KEY}.txt`,
  `/a'b/../${KEY}.txt`,
  `/'a/../${KEY}.txt`,
  `/\`a/../${KEY}.txt`,
  `/a"b\\..\\${KEY}.txt`,
  `/(/../${KEY}.txt`,
  `/a/../${KEY}.txt?x=1`,
  `/${KEY}.txt#x`,
  "/a/../robots.txt",
];

/** Targets that pass: the plain spelling, and everything that is no root `<name>.txt`. */
const PLAIN = [
  `/${KEY}.txt`,
  `/${KEY}.txt?x=/a/../b`,
  `/${KEY}.TXT`,
  "/robots.txt",
  "/",
  "/jobs/1",
  "/a/../jobs",
  `/${KEY}.txt/`,
  `/a/${KEY}.txt`,
  `/a/../b/${KEY}.txt`,
  `/%5C..%5C${KEY}.txt`,
  `/${KEY}.xml`,
  `/a/../${KEY}`,
];

let server: Server | undefined;
afterEach(() => server?.close());

/** The middleware in front of an app that answers every request with what it was asked. */
async function listen(): Promise<number> {
  const app = express();
  app.use(rootTextFileAsSpelled());
  app.use((req, res) => {
    res.status(200).end(`reached ${req.originalUrl}`);
  });
  server = app.listen(0, "127.0.0.1");
  await once(server, "listening");
  return (server.address() as AddressInfo).port;
}

/** One request with the target exactly as written — `fetch` would resolve it first. */
async function raw(port: number, target: string): Promise<string> {
  const socket = connect(port, "127.0.0.1");
  socket.end(`GET ${target} HTTP/1.1\r\nHost: app.test\r\nConnection: close\r\n\r\n`);
  let answer = "";
  for await (const chunk of socket) answer += String(chunk);
  return answer;
}

describe("a root <name>.txt is answered only as spelled", () => {
  it.each(HIDDEN)("refuses %s", (target) => {
    // Not vacuous: the handler would have been given the root file's path.
    expect(new URL(`http://app.test${target}`).pathname).toMatch(/^\/[^/]+\.txt$/);
    expect(hidesRootTextFile(target)).toBe(true);
  });

  it.each(PLAIN)("passes %s", (target) => {
    expect(hidesRootTextFile(target)).toBe(false);
  });

  it("answers a hidden spelling 404 with no body before the app, over the wire", async () => {
    const port = await listen();
    for (const target of HIDDEN) {
      const answer = await raw(port, target);
      expect(answer, target).toMatch(/^HTTP\/1\.1 404 /);
      expect(answer.toLowerCase(), target).toContain("x-robots-tag: noindex, nofollow");
      expect(answer.toLowerCase(), target).toContain("cache-control: private, no-store");
      expect(answer, target).not.toContain("reached");
      expect(answer.split("\r\n\r\n")[1], target).toBe("");
    }
    for (const target of [`/${KEY}.txt`, `/${KEY}.txt?x=1`, "/robots.txt", "/a/../jobs"]) {
      expect(await raw(port, target), target).toContain(`reached ${target}`);
    }
  });

  it("stands in the server after the access log and before the body limit and the app", () => {
    const source = readFileSync(new URL("./server.ts", import.meta.url), "utf8");
    const order = [
      "app.use(accessLog(routes));",
      "app.use(rootTextFileAsSpelled());",
      "app.use(bodyLimit(routes));",
      'app.all("/{*splat}"',
    ].map((line) => source.indexOf(line));
    expect(order.every((at) => at !== -1)).toBe(true);
    expect(order).toEqual([...order].sort((a, b) => a - b));
    expect(source.split("rootTextFileAsSpelled()").length - 1).toBe(1);
  });
});

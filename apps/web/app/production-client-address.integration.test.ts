import type { ChildProcess } from "node:child_process";
import { createTestDb, type TestDb } from "@matchwire/db/testing";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
  ensureServerBundle,
  productionEnv,
  spawnProductionServer,
  waitForExit,
  waitForReady,
} from "./testing/production-server";

/**
 * Whose count a sign-in attempt adds to, on the REAL production server: the
 * library's limiter is on only there, and the address is decided in
 * `server.ts`, which no other lane runs. Each realm's `/sign-in/email` takes
 * three attempts in ten seconds from one address; a wrong password is a 401
 * and the attempt after the third is a 429.
 *
 * The proxy in front is played by {@link behindEdge}: it writes `X-Real-IP`
 * itself, over whatever the sender wrote, and gives `X-Forwarded-For` each of
 * the shapes a proxy chain can give it. Every case uses addresses of its own,
 * so no case waits for another's ten seconds to pass.
 */

const REALMS = [
  ["candidate", "/api/auth/sign-in/email"],
  ["staff", "/api/org-auth/sign-in/email"],
] as const;
const EDGE = "192.0.2.200";
/** The start of the line the library writes once, when it first has no address to count by. */
const NO_ADDRESS = "Rate limiting could not determine a client IP";

interface Sent {
  client: string;
  written: string;
}

/** What `X-Forwarded-For` holds when the request reaches the app. */
const SHAPES: [string, (sent: Sent) => string][] = [
  ["the client alone", ({ client }) => client],
  ["the client, then the edge", ({ client }) => `${client}, ${EDGE}`],
  ["the sender's text, then the client", ({ client, written }) => `${written}, ${client}`],
  [
    "the sender's text, the client, then the edge",
    ({ client, written }) => `${written}, ${client}, ${EDGE}`,
  ],
];

const behindEdge = (shape: (sent: Sent) => string, sent: Sent) => ({
  "x-real-ip": sent.client,
  "x-forwarded-for": shape(sent),
});

interface Run {
  child: ChildProcess;
  baseUrl: string;
  output: () => string;
}

let t: TestDb;
const running: Run[] = [];

async function start(trustProxy: string): Promise<Run> {
  const child = spawnProductionServer({
    ...productionEnv(t.url),
    MW_TRUST_PROXY: trustProxy,
    // Vitest's own mark, inherited. Under it the library takes the process for
    // a test and counts a request without an address as 127.0.0.1, unwarned.
    TEST: "",
    // Held empty, so that an unset setting means the same on every machine.
    RAILWAY_ENVIRONMENT_NAME: "",
    // The library's in-memory counters: the shared store is not under test.
    UPSTASH_REDIS_REST_URL: "",
    UPSTASH_REDIS_REST_TOKEN: "",
  });
  let output = "";
  for (const stream of [child.stdout, child.stderr]) {
    stream?.on("data", (chunk: Buffer) => {
      output += String(chunk);
    });
  }
  const run = { child, baseUrl: await waitForReady(child, 60_000), output: () => output };
  running.push(run);
  return run;
}

async function attempt(run: Run, path: string, headers: Record<string, string>): Promise<number> {
  const response = await fetch(`${run.baseUrl}${path}`, {
    method: "POST",
    headers: { origin: run.baseUrl, "content-type": "application/json", ...headers },
    body: JSON.stringify({ email: "nobody@example.com", password: "a-wrong-password" }),
    signal: AbortSignal.timeout(15_000),
  });
  await response.arrayBuffer();
  return response.status;
}

/** One attempt for each header set, one after the other. */
async function attempts(run: Run, path: string, sent: Record<string, string>[]): Promise<number[]> {
  const statuses: number[] = [];
  for (const headers of sent) statuses.push(await attempt(run, path, headers));
  return statuses;
}

/** A new text in the header each time: what a sender would write to look like someone else. */
let texts = 0;
const newText = () => `203.0.113.${++texts}`;

beforeAll(async () => {
  ensureServerBundle();
  t = await createTestDb();
}, 300_000);

afterAll(async () => {
  for (const { child } of running) {
    if (child.exitCode !== null) continue;
    const gone = new Promise((resolvePromise) => child.once("exit", resolvePromise));
    child.kill("SIGTERM");
    await gone;
  }
  await t?.drop();
});

describe("behind a proxy that writes X-Real-IP", () => {
  let run: Run;
  beforeAll(async () => {
    run = await start("x-real-ip");
  }, 120_000);

  describe.each(REALMS)("the %s side", (realm, path) => {
    it.each(SHAPES.map(([name, shape], index) => ({ name, shape, index })))(
      "X-Forwarded-For holds $name: two people have a count each, and one sender has one count",
      async ({ shape, index }) => {
        const person = (host: number) => `198.51.${realm === "staff" ? 100 : 101}.${host}`;
        const three = (client: string) =>
          Array.from({ length: 3 }, () => behindEdge(shape, { client, written: newText() }));
        const [first, second] = [person(index * 2 + 1), person(index * 2 + 2)];
        expect(await attempts(run, path, three(first))).toEqual([401, 401, 401]);
        // The fourth, under a text never written before, is still the first person's.
        const fourth = behindEdge(shape, { client: first, written: newText() });
        expect(await attempt(run, path, fourth)).toBe(429);
        // And the first person's used-up count takes nothing from the second.
        expect(await attempts(run, path, three(second))).toEqual([401, 401, 401]);
      },
    );
  });

  it("found an address for every attempt", () => {
    expect(run.output()).not.toContain(NO_ADDRESS);
  });
});

// A server for each case: in memory the library keeps one count for both realms.
describe("without a proxy", () => {
  it.each(REALMS)(
    "MW_TRUST_PROXY=0, the %s side: a written header changes nothing",
    async (_realm, path) => {
      const run = await start("0");
      const written = Array.from({ length: 4 }, () => ({
        "x-forwarded-for": newText(),
        "x-real-ip": newText(),
      }));
      expect(await attempts(run, path, written)).toEqual([401, 401, 401, 429]);
      expect(run.output()).not.toContain(NO_ADDRESS);
    },
    120_000,
  );

  it.each(REALMS)(
    "the default, the %s side: a request without the header is counted by its connection",
    async (_realm, path) => {
      const run = await start("");
      expect(await attempts(run, path, [{}, {}, {}, {}])).toEqual([401, 401, 401, 429]);
      // Another address has its own count, so the four above were not a shared one.
      expect(await attempt(run, path, { "x-forwarded-for": newText() })).toBe(401);
      expect(run.output()).not.toContain(NO_ADDRESS);
    },
    120_000,
  );
});

it("a setting nobody can read stops the server as it starts, and the error names it", async () => {
  const child = spawnProductionServer({ ...productionEnv(t.url), MW_TRUST_PROXY: "two" });
  const exit = await waitForExit(child, 60_000);
  expect(exit.timedOut).toBe(false);
  expect(exit.code).not.toBe(0);
  expect(exit.stderr).toContain("MW_TRUST_PROXY must be");
  expect(exit.stdout).not.toContain("listening on");
}, 120_000);

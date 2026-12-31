import { once } from "node:events";
import { readFileSync } from "node:fs";
import type { Server } from "node:http";
import { type AddressInfo, connect } from "node:net";
import {
  SECRET_PATH_PATTERNS,
  scrubSentryEvent,
  scrubSentrySpan,
} from "@matchwire/observability/scrub";
import type { RouteConfigEntry } from "@react-router/dev/routes";
import { betterAuth } from "better-auth";
import express from "express";
import { matchRoutes, type RouteObject } from "react-router";
import { afterEach, describe, expect, it } from "vitest";
import { candidateAuthOptions } from "./app/auth/candidate.server";
import { staffAuthOptions } from "./app/auth/staff.server";
import { coreRoutes } from "./app/routes";
import { hidesSecretPath, secretPathAsSpelled } from "./server-secret-path.ts";

/**
 * The gate against what it is for: every spelling of a request target that
 * the app would answer as a secret path either is one the URL parser leaves
 * as it is and the scrubber reads whole — its secret segment replaced
 * everywhere an event holds a URL — or never reaches the app. "Would answer" is asked of the real route table and
 * of both realms' real auth library, built without a database: an endpoint
 * that is reached answers something other than 404, or throws on the
 * database it was not given.
 */

/** A value no text pattern of the scrubber would redact on its own (held by a control below). */
const TOKEN = "tokprobe7Qz";

const CANDIDATE = "/api/auth/reset-password";
const STAFF = "/api/org-auth/reset-password";
const REALMS = [CANDIDATE, STAFF] as const;

const noDb = {} as Parameters<typeof candidateAuthOptions>[0];
// The library's own logger is off: with no database, its startup seeding fails and says so.
const quiet = { logger: { disabled: true } };
const AUTH = {
  "api/auth/*": betterAuth({ ...candidateAuthOptions(noDb, {}, async () => {}), ...quiet }),
  "api/org-auth/*": betterAuth({ ...staffAuthOptions(noDb, {}), ...quiet }),
} as const;

/** The route table as the router matches it, layouts, index routes and nesting kept. */
function routeObjects(entries: RouteConfigEntry[]): RouteObject[] {
  return entries.map(
    (entry) =>
      ({
        path: entry.path,
        index: entry.index,
        caseSensitive: entry.caseSensitive,
        children: entry.children ? routeObjects(entry.children) : undefined,
      }) as RouteObject,
  );
}
const ROUTES = routeObjects(coreRoutes);

/** The URL the framework's express adapter builds for a request target, or `undefined` when it does not parse. */
function requestUrl(target: string): URL | undefined {
  try {
    return new URL(`http://app.test${target}`);
  } catch {
    return undefined;
  }
}

/** Whether the app, given `target`, answers it at an auth endpoint: the route table picks a realm's mount and the realm's library does not answer 404. */
async function answersAsAuthEndpoint(target: string): Promise<boolean> {
  const url = requestUrl(target);
  if (url === undefined) return false;
  const route = matchRoutes(ROUTES, url.pathname)
    ?.flatMap((match) => (match.route.path ? [match.route.path] : []))
    .join("/");
  if (route !== "api/auth/*" && route !== "api/org-auth/*") return false;
  try {
    return (await AUTH[route].handler(new Request(url))).status !== 404;
  } catch {
    return true;
  }
}

/** How often the token is left on an event, a transaction and a lone span that hold `target` in every place an SDK writes a URL. */
function tokensLeft(target: string, scrub: boolean): number {
  const url = `https://app.test${target}`;
  const data = {
    url: target,
    "http.url": url,
    "http.target": target,
    "url.path": target,
    "url.full": url,
  };
  const event = {
    message: `GET ${target} failed`,
    transaction: `GET ${target}`,
    request: { method: "GET", url, headers: { host: "app.test" } },
    exception: { values: [{ type: "Error", value: `Unexpected response for ${url}` }] },
    breadcrumbs: [
      { category: "navigation", message: target, data: { from: target, to: target } },
      { category: "console", message: `GET ${url} 500` },
    ],
    contexts: { trace: { op: "http.server", description: `GET ${target}`, data } },
    spans: [{ op: "http.server", description: `GET ${target}`, data }],
    extra: { url },
  };
  const span = {
    op: "http.server",
    description: `GET ${target}`,
    data: { ...data, "sentry.op": "http.server", transaction: `GET ${target}` },
  };
  const sent = scrub ? [scrubSentryEvent(event), scrubSentrySpan(span)] : [event, span];
  return JSON.stringify(sent).split(TOKEN).length - 1;
}

/** `path` cut at every `/`: the pieces and, between them, the separators. */
const segmentsOf = (path: string) => path.slice(1).split("/");

/** `segments` joined behind a leading `/`, the separator in front of segment `at` written as `separator`. */
function joined(segments: string[], at = -1, separator = "/"): string {
  return segments.map((segment, index) => (index === at ? separator : "/") + segment).join("");
}

/** `segments` with the segments of `run` put in front of segment `at`. */
function inserted(segments: string[], at: number, run: string): string[] {
  return [...segments.slice(0, at), ...run.split("/"), ...segments.slice(at)];
}

/** A segment and the segment that takes it back, as a URL parser resolves them — or one that resolves to nothing. */
const FOLDED = [
  ".",
  "%2e",
  "%2E",
  "x/..",
  "x/%2e%2e",
  "x/%2E%2E",
  "x/.%2e",
  "x/%2e.",
  "a'b/..",
  'a"b/..',
  "'/..",
  "a`b/..",
  "(/..",
  "x\\..",
  "a'b\\..",
];

/**
 * Every spelling of `plain` this file generates: a folded run in front of
 * each segment, each separator but the first written `\`, the two together,
 * and the spellings a URL parser leaves as they are.
 */
function spellingsOf(plain: string): string[] {
  const segments = segmentsOf(plain);
  const out = new Set<string>([plain]);
  for (let at = 0; at < segments.length; at++) {
    const folded = FOLDED.map((run) => inserted(segments, at, run));
    for (const withRun of folded) {
      out.add(joined(withRun));
      // The same run with one separator of the result written `\`.
      for (let slash = 1; slash < withRun.length; slash++) out.add(joined(withRun, slash, "\\"));
    }
    if (at > 0) out.add(joined(segments, at, "\\"));
  }
  out.add(
    segments
      .map((segment) => `\\${segment}`)
      .join("")
      .replace("\\", "/"),
  );
  // Spellings the parser does not change.
  const [head, ...rest] = segments;
  out.add(plain.toUpperCase().replace(TOKEN.toUpperCase(), TOKEN));
  out.add(`${plain}/`);
  out.add(`${plain};x`);
  out.add(`/${plain}`);
  out.add(`/${head}//${rest.join("/")}`);
  out.add(plain.replace(`/${TOKEN}`, `//${TOKEN}`));
  out.add(plain.replace(`/${TOKEN}`, `%2F${TOKEN}`));
  out.add(plain.replace(`/${TOKEN}`, `;x/${TOKEN}`));
  out.add(plain.replace("-", "%2D"));
  // Spellings the parser does not change inside the secret segment, where a quote ends a URL for the scrubber.
  for (const mark of [
    "'",
    '"',
    "`",
    "(",
    ")",
    ",",
    "=",
    ":",
    "@",
    "!",
    "$",
    "&",
    "+",
    "*",
    "~",
    "[",
    "]",
    "|",
    ".",
  ]) {
    out.add(plain.replace(`/${TOKEN}`, `/x${mark}${TOKEN}`));
    out.add(plain.replace(`/${TOKEN}`, `/${mark}${TOKEN}`));
    out.add(`${plain}${mark}x`);
  }
  out.add(plain.replace(`/${TOKEN}`, `/%74${TOKEN.slice(1)}`));
  out.add(plain.replace(`/${TOKEN}`, `/x%2F${TOKEN}`));
  out.add(`${plain}%2F`);
  out.add(`${plain}.data`);
  out.add(`/%61${plain.slice(2)}`);
  return [...out];
}

/** Spellings measured by hand as answered with the token left on the record: the grounding's, and one the review found. */
const MEASURED = REALMS.flatMap((base) => [
  `${base}/x/../${TOKEN}`,
  `${base}/./${TOKEN}`,
  `${base}/x/%2e%2e/${TOKEN}`,
  `${base}/x/.%2e/${TOKEN}`,
  `${base}/%2e/${TOKEN}`,
  `${base}\\${TOKEN}`,
  `${base.replaceAll("/", "\\").replace("\\", "/")}\\${TOKEN}`,
  `${base}/a'b/../${TOKEN}`,
  `${base}/a"b/../${TOKEN}`,
  `${base}/'/../${TOKEN}`,
  `/x/..${base}/${TOKEN}`,
  `${base.replace("/reset-password", "/x/../reset-password")}/${TOKEN}`,
  `${base}/x/../${TOKEN}?callbackURL=/reset`,
  // Spelled as the parser leaves it, and read by the scrubber only up to the quote.
  `${base}/x'${TOKEN}`,
]);

/** Targets the gate passes: the plain spellings, and paths that resolve to no secret. */
const PASSES = [
  `${CANDIDATE}/${TOKEN}`,
  `${STAFF}/${TOKEN}`,
  `${CANDIDATE}/${TOKEN}?callbackURL=/a/../b`,
  `${CANDIDATE}/${TOKEN}?callbackURL=/a'b`,
  `${STAFF}/${TOKEN};x`,
  `/API/AUTH/RESET-PASSWORD/${TOKEN}`,
  `${CANDIDATE}/${TOKEN}/`,
  "/a/../jobs",
  "/api/auth/x/../sign-in/email",
  "/",
  "/messages/x/../1",
  "/jobs/1/./apply",
  `http://app.test${CANDIDATE}/x/../${TOKEN}`,
];

let server: Server | undefined;
afterEach(() => server?.close());

/** The middleware in front of an app that answers every request with what it was asked. */
async function listen(): Promise<number> {
  const app = express();
  app.use(secretPathAsSpelled());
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

describe("a path with a secret segment is answered only as spelled", () => {
  it("refuses, over the wire and before the app, every measured spelling the app would have answered", async () => {
    const port = await listen();
    for (const target of MEASURED) {
      // Not vacuous: without the gate the endpoint is reached, and the token stays on the record.
      expect(await answersAsAuthEndpoint(target), target).toBe(true);
      expect(tokensLeft(target, true), target).toBeGreaterThan(0);

      const answer = await raw(port, target);
      expect(answer, target).toMatch(/^HTTP\/1\.1 404 /);
      expect(answer.toLowerCase(), target).toContain("x-robots-tag: noindex, nofollow");
      expect(answer.toLowerCase(), target).toContain("cache-control: private, no-store");
      expect(answer, target).not.toContain("reached");
      expect(answer.split("\r\n\r\n")[1], target).toBe("");
    }
  });

  it("passes the plain spellings and every path that resolves to no secret", async () => {
    const port = await listen();
    for (const target of PASSES) {
      expect(hidesSecretPath(target), target).toBe(false);
      expect(await raw(port, target), target).toContain(`reached ${target}`);
    }
    // The absolute form is no way round: the app is handed it as a path under `//`, which no route takes.
    expect(await answersAsAuthEndpoint(`http://app.test${CANDIDATE}/x/../${TOKEN}`)).toBe(false);
  });

  it("leaves no token on any record of a generated spelling that passes and is answered", async () => {
    // The control: the token is on the unscrubbed record, and no text pattern takes it by itself.
    expect(tokensLeft(`${CANDIDATE}/${TOKEN}`, false)).toBeGreaterThan(10);
    expect(tokensLeft(`/jobs/${TOKEN}`, true)).toBeGreaterThan(10);

    for (const base of REALMS) {
      const spellings = spellingsOf(`${base}/${TOKEN}`);
      const tally = { passedAnswered: 0, passedUnanswered: 0, refusedAnswered: 0, refusedLeft: 0 };
      for (const target of spellings) {
        const answered = await answersAsAuthEndpoint(target);
        if (hidesSecretPath(target)) {
          if (answered) tally.refusedAnswered++;
          if (answered && tokensLeft(target, true) > 0) tally.refusedLeft++;
          continue;
        }
        if (!answered) {
          tally.passedUnanswered++;
          continue;
        }
        tally.passedAnswered++;
        expect(tokensLeft(target, true), target).toBe(0);
      }
      // Not vacuous, in each direction: the family holds spellings that pass
      // and are answered, spellings that pass to a 404, and spellings the
      // gate alone keeps a token off the record for.
      expect(spellings.length, base).toBeGreaterThan(100);
      expect(tally.passedAnswered, base).toBeGreaterThanOrEqual(20);
      expect(tally.passedUnanswered, base).toBeGreaterThanOrEqual(5);
      expect(tally.refusedAnswered, base).toBeGreaterThan(50);
      expect(tally.refusedLeft, base).toBeGreaterThan(50);
    }
  });

  it("passes a spelling the parser leaves alone, which the auth library answers 404", async () => {
    for (const target of [
      `/api//auth/reset-password/${TOKEN}`,
      `/api/auth/reset%2Dpassword/${TOKEN}`,
      `/api/auth/reset-password//${TOKEN}`,
      `/api/auth/reset-password%2F${TOKEN}`,
    ]) {
      expect(hidesSecretPath(target), target).toBe(false);
      expect(await answersAsAuthEndpoint(target), target).toBe(false);
    }
    // A target no URL parser reads passes untouched.
    const unread = `:x${CANDIDATE}/x/../${TOKEN}`;
    expect(requestUrl(unread)).toBeUndefined();
    expect(hidesSecretPath(unread)).toBe(false);
  });

  it.each([...SECRET_PATH_PATTERNS])(
    "refuses a folded spelling of %s, read off the scrubber's list",
    (pattern) => {
      const plain = pattern.replace(/:[\w-]+/g, "probe-secret-value");
      expect(plain).not.toBe(pattern);
      expect(hidesSecretPath(plain)).toBe(false);
      const segments = segmentsOf(plain);
      for (let at = 0; at < segments.length; at++) {
        for (const run of ["x/..", ".", "x/%2e%2e"]) {
          const target = joined(inserted(segments, at, run));
          expect(hidesSecretPath(target), target).toBe(true);
        }
      }
      expect(hidesSecretPath(`${plain}/x/..`), "a fold behind the pattern").toBe(true);
    },
  );

  it("never refuses a path the scrubber does not replace, however it is spelled", () => {
    for (const target of ["/messages/x/../1", "/org/x/../invitations/1", "/x/../robots.txt.bak"]) {
      expect(hidesSecretPath(target), target).toBe(false);
    }
  });

  it("stands in the server once, after the access log and before the body limit and the app", () => {
    const source = readFileSync(new URL("./server.ts", import.meta.url), "utf8");
    const order = [
      "app.use(accessLog(routes));",
      "app.use(secretPathAsSpelled());",
      "app.use(bodyLimit(routes));",
      'app.all("/{*splat}"',
    ].map((line) => source.indexOf(line));
    expect(order.every((at) => at !== -1)).toBe(true);
    expect(order).toEqual([...order].sort((a, b) => a - b));
    expect(source.split("secretPathAsSpelled()").length - 1).toBe(1);
  });
});

import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { connect } from "node:net";
import { dirname, join } from "node:path";
import { test } from "node:test";
import { setTimeout as wait } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import {
  INDEXNOW_HOST_KEY_CASES,
  INDEXNOW_KEY_CASES,
} from "../../../packages/schema/src/boundary/indexnow.ts";
import {
  carriesKey,
  DOCS_INDEXNOW_KEY_VARIABLE,
  docsIndexNowKey,
  isKeyFileRequest,
  isRetiredKeyFileRequest,
  keyFileAnswer,
  noSuchFileAnswer,
} from "../lib/indexnow-key.ts";
import {
  type AnswerWithin,
  LOOPBACK_SERVER_ARGS,
  listeningOrigin,
  spawnTestServer,
} from "./test-server.mts";

const DOCS_ROOT = join(dirname(fileURLToPath(import.meta.url)), "..");
// Fresh values each run: a build whose server copied its cache to disk would
// keep what it was asked for under `.next`, and a value an earlier run used
// would be found there again.
const RUN = randomBytes(6).toString("hex");
const KEY = `Docs-Key-${RUN}-Zq`;
const SHORT_KEY = `pL${RUN.slice(0, 6)}`;
const LONG_KEY = `Pl4-${RUN}-`.repeat(8).slice(0, 128);
/** A key no server here holds. */
const OTHER_KEY = `Other-Key-${RUN}-Zq`;
const STEM = "indexnow-key";
const RETIRED = "/indexnow-key.txt";
const PLAIN = "text/plain; charset=utf-8";
const PRIVATE = { "X-Robots-Tag": "noindex", "Cache-Control": "private, no-store" };
/** The keys a server here holds: none may reach what the process writes or what Next keeps on disk. */
const HELD = [KEY, SHORT_KEY, LONG_KEY];
/**
 * Where Next would copy the pages it rendered for paths it was asked for. The
 * docs server keeps that cache off disk (`request-writes-nothing.test.mts`
 * holds it), so this is read only if that has stopped holding.
 */
const ROUTE_CACHE = join(DOCS_ROOT, ".next", "server", "route-cache");

/** Swaps the case of every letter: another spelling a case-folding server would take for the same file. */
const swapCase = (value: string) =>
  value.replace(/[a-zA-Z]/g, (letter) =>
    letter === letter.toLowerCase() ? letter.toUpperCase() : letter.toLowerCase(),
  );

/** `text` with every character percent-encoded, `rounds` times over. */
const encoded = (text: string, rounds = 1): string =>
  rounds === 0
    ? text
    : encoded(
        [...text].map((char) => `%${char.charCodeAt(0).toString(16).padStart(2, "0")}`).join(""),
        rounds - 1,
      );

/**
 * Targets that carry `key` without being its key file, as they are sent:
 * spellings a server that resolved, decoded or case-folded the target would
 * take for the file, and places Next could write the key from — a path no
 * file can be named after, its image endpoint's `url`, a query. A process that
 * holds the key answers every one itself.
 */
const carrying = (key: string) => [
  `/${key}.TXT`,
  `/${key}.txt/`,
  `/${key}.txt.`,
  `/${key}`,
  `/${key}.txt.bak`,
  `/ja/${key}.txt`,
  `//${key}.txt`,
  `/a/../${key}.txt`,
  `/./${key}.txt`,
  `/.\\${key}.txt`,
  `\\${key}.txt`,
  `/%2e/${key}.txt`,
  `/${key}%2Etxt`,
  `/${key}.txt%20`,
  `/${key}.txt%00`,
  `/${key}.txt;x`,
  `/"${key}".txt`,
  `/${key}.txt#x`,
  `/${key}.txt${"a".repeat(300)}`,
  `http://docs.test/${key}.txt`,
  `/docs?next=/${key}.txt`,
  `/_next/image?url=/${key}.txt&w=64&q=75`,
  // Split by a tab or a newline: a URL parser removes them, so the key is
  // whole again where Next parses the URL its image endpoint was handed.
  `/_next/image?url=/${key.slice(0, 3)}%09${key.slice(3)}.txt&w=64&q=75`,
  `/_next/image?url=/${key.slice(0, 3)}%0A${key.slice(3)}.txt&w=64&q=75`,
  `/_next/image?url=/${key.slice(0, 3)}%0D${key.slice(3)}.txt&w=64&q=75`,
  `/_next/image?url=/${key.slice(0, 2)}%09${key.slice(2, 5)}%0d%0a${key.slice(5)}.txt&w=64&q=75`,
  `/_next/image?url=/${key.slice(0, 3)}%09${key.slice(3)}.txt%2500&w=64&q=75`,
  `/_next/image?url=/${key.slice(0, 3)}%09${key.slice(3)}.txt${"a".repeat(300)}&w=64&q=75`,
  `/_next/image?url=/${key.slice(0, 3)}%2509${key.slice(3)}.txt&w=64&q=75`,
  `/${key.slice(0, 3)}%09${key.slice(3)}.txt`,
  `/${key.slice(0, 3)}%0a${key.slice(3)}.txt?x=1`,
  // Percent-encoded, in part and whole, once and again: Next decodes a path
  // once and what its image endpoint fetches once more.
  `/${encoded(key.slice(0, 1))}${key.slice(1)}.txt`,
  `/${key.slice(0, -1)}${encoded(key.slice(-1)).toUpperCase()}.txt`,
  `/${encoded(key)}.txt`,
  `/${encoded(key, 2)}.txt`,
  `/${encoded(key.slice(0, 1), 3)}${key.slice(1)}.txt`,
  `/_next/image?url=${encoded(`/${encoded(key.slice(0, 1))}${key.slice(1)}.txt`)}&w=64&q=75`,
];

/** Targets that do not carry `key` and are not its file: they go to Next like any unknown path. */
const strangers = (key: string) => [`/${swapCase(key)}.txt`, `/${key.slice(0, -1)}.txt`];

/** A name of `key`'s length and shape that no server here holds a key under. */
const unheld = (key: string) => `Q${key.slice(1)}`;

// The table's rows that are not a key. Surrounding whitespace is dropped
// before the value is judged, so the rows that only whitespace keeps from
// being a key ARE one here; they are named, not skipped.
const NOT_KEYS = INDEXNOW_KEY_CASES.filter(([, valid]) => !valid).map(([value]) => value);
const KEY_ONCE_TRIMMED = NOT_KEYS.filter(
  (value): value is string => typeof value === "string" && value !== value.trim(),
);

test("the variable is MW_DOCS_INDEXNOW_KEY, read trimmed, and only a key a host may serve is a key", () => {
  assert.equal(DOCS_INDEXNOW_KEY_VARIABLE, "MW_DOCS_INDEXNOW_KEY");
  assert.deepEqual(docsIndexNowKey({}), { key: null, malformed: false });
  for (const empty of ["", " ", "\n\t "])
    assert.deepEqual(docsIndexNowKey({ MW_DOCS_INDEXNOW_KEY: empty }), {
      key: null,
      malformed: false,
    });
  assert.deepEqual(docsIndexNowKey({ MW_DOCS_INDEXNOW_KEY: ` ${KEY}\n` }), {
    key: KEY,
    malformed: false,
  });
  // The app's key is another host's: it is never read here.
  assert.deepEqual(docsIndexNowKey({ MW_INDEXNOW_KEY: KEY }), { key: null, malformed: false });
  assert.deepEqual(KEY_ONCE_TRIMMED, ["a1b2c3d4\n"]);
  for (const value of NOT_KEYS) {
    if (typeof value !== "string" || value === "") continue;
    const expected = KEY_ONCE_TRIMMED.includes(value)
      ? { key: value.trim(), malformed: false }
      : { key: null, malformed: true };
    assert.deepEqual(docsIndexNowKey({ MW_DOCS_INDEXNOW_KEY: value }), expected, value);
  }
  // The retired file's stem fits the protocol's shape and is no host's key.
  assert.deepEqual(docsIndexNowKey({ MW_DOCS_INDEXNOW_KEY: ` ${STEM} ` }), {
    key: null,
    malformed: true,
  });
  for (const [value, valid] of INDEXNOW_HOST_KEY_CASES) {
    if (typeof value !== "string" || value === "") continue;
    assert.equal(docsIndexNowKey({ MW_DOCS_INDEXNOW_KEY: value }).key, valid ? value : null, value);
  }
});

test("the retired fixed file is recognised by its spelling alone, before any query", () => {
  for (const target of [RETIRED, `${RETIRED}?x=1`, `${RETIRED}?`, `${RETIRED}?a?b`])
    assert.equal(isRetiredKeyFileRequest(target), true, target);
  for (const target of [
    undefined,
    "/",
    `${RETIRED}/`,
    "/indexnow-key",
    `/${RETIRED}`,
    `/en${RETIRED}`,
    "/INDEXNOW-KEY.txt",
    `/docs?next=${RETIRED}`,
  ])
    assert.equal(isRetiredKeyFileRequest(target), false, String(target));
  assert.deepEqual(noSuchFileAnswer(), { status: 404, headers: PRIVATE, body: "" });
});

test("the key file is one spelling, on a production deployment that has a key", () => {
  for (const key of [KEY, SHORT_KEY, LONG_KEY]) {
    for (const target of [`/${key}.txt`, `/${key}.txt?x=1`, `/${key}.txt?`, `/${key}.txt?a?b`])
      assert.equal(isKeyFileRequest(target, key, true), true, target);
    for (const target of [undefined, "", "/", RETIRED, ...carrying(key), ...strangers(key)])
      assert.equal(isKeyFileRequest(target, key, true), false, String(target));
    assert.equal(isKeyFileRequest(`/${key}.txt`, key, false), false);
    assert.equal(isKeyFileRequest(`/${key}.txt`, null, true), false);
    assert.equal(isKeyFileRequest(`/${key}.txt`, OTHER_KEY, true), false);
  }
  // A target of the same byte length is compared whole, not by a prefix.
  assert.equal(isKeyFileRequest(`/${KEY.slice(0, -1)}X.txt`, KEY, true), false);
  assert.equal(isKeyFileRequest(`/${KEY}.tx?`, KEY, true), false);
});

test("a target carries the key wherever it holds it, as sent or percent-encoded, and not otherwise", () => {
  for (const key of [KEY, SHORT_KEY, LONG_KEY]) {
    for (const target of [`/${key}.txt`, `/${key}.txt?x=1`, `/?${key}`, key, ...carrying(key)])
      assert.equal(carriesKey(target, key), true, target);
    // Encoded as deep as the search goes, and one deeper than that.
    assert.equal(carriesKey(`/${encoded(key.slice(0, 1), 8)}${key.slice(1)}.txt`, key), true);
    assert.equal(carriesKey(`/${encoded(key.slice(0, 1), 9)}${key.slice(1)}.txt`, key), false);
    for (const target of [
      undefined,
      "",
      "/",
      "/docs",
      RETIRED,
      `/${OTHER_KEY}.txt`,
      `/${unheld(key)}.txt`,
      `/${key.slice(1)}.txt`,
      `/${key.slice(0, 4)}/${key.slice(4)}.txt`,
      `/${key.slice(0, 4)}%2F${key.slice(4)}.txt`,
      `/${key.slice(0, 4)}%20${key.slice(4)}.txt`,
      `/${key.slice(0, 4)}%00${key.slice(4)}.txt`,
      `/${key.slice(0, 4)}%0B${key.slice(4)}.txt`,
      "/%",
      "/%zz%4",
      ...strangers(key),
    ])
      assert.equal(carriesKey(target, key), false, String(target));
    assert.equal(carriesKey(`/${key}.txt`, null), false);
  }
  // The stem is no key, so no process holds it: the retired path carries nothing.
  assert.equal(docsIndexNowKey({ MW_DOCS_INDEXNOW_KEY: STEM }).key, null);
});

test("the key answer: the key alone as plain text, kept out of every index and cache; 405 for another method", () => {
  for (const method of ["GET", "HEAD"])
    assert.deepEqual(keyFileAnswer(method, KEY), {
      status: 200,
      headers: { ...PRIVATE, "Content-Type": PLAIN },
      body: KEY,
    });
  for (const method of ["POST", "PUT", "DELETE", "OPTIONS", "PATCH", undefined])
    assert.deepEqual(keyFileAnswer(method, KEY), {
      status: 405,
      headers: { ...PRIVATE, Allow: "GET, HEAD" },
      body: "",
    });
});

// The real server, once per configuration. Every variable the answer reads
// is pinned here, so the shell's own values never decide a case.
type Started = { origin: string; port: number; output: () => string; stop: () => Promise<void> };
/** The limit each started server puts on a wait for its answer, by its port. */
const answerWithin = new Map<number, AnswerWithin>();
type Configuration = { key?: string; deployment?: string; railway?: string };
async function start({ key, deployment, railway }: Configuration): Promise<Started> {
  const env: Record<string, string | undefined> = {
    ...process.env,
    NEXT_TELEMETRY_DISABLED: "1",
    MW_DOCS_INDEXNOW_KEY: key,
    MW_DEPLOYMENT_ENV: deployment,
    RAILWAY_ENVIRONMENT_NAME: railway,
  };
  for (const name of Object.keys(env)) if (env[name] === undefined) delete env[name];
  const owned = spawnTestServer(
    process.execPath,
    ["--experimental-strip-types", join(DOCS_ROOT, "server.mts"), ...LOOPBACK_SERVER_ARGS],
    { cwd: DOCS_ROOT, env: env as NodeJS.ProcessEnv },
  );
  let output = "";
  await owned.spawned;
  owned.child.stdout?.on("data", (chunk: Buffer) => {
    output += String(chunk);
  });
  owned.child.stderr?.on("data", (chunk: Buffer) => {
    output += String(chunk);
  });
  try {
    const origin = await listeningOrigin(owned.child, () => output);
    const port = Number(new URL(origin).port);
    answerWithin.set(port, owned.answerWithin);
    return { origin, port, output: () => output, stop: owned.stop };
  } catch (error) {
    await owned.stop();
    throw error;
  }
}

/** Starts one server per configuration, runs `body`, and stops them all whatever happened. */
async function withServers<Names extends string>(
  configurations: Record<Names, Configuration>,
  body: (servers: Record<Names, Started>) => Promise<void>,
) {
  const names = Object.keys(configurations) as Names[];
  const all = await Promise.allSettled(names.map((name) => start(configurations[name])));
  const started = all.flatMap((result) => (result.status === "fulfilled" ? [result.value] : []));
  try {
    const failed = all.find((result) => result.status === "rejected");
    if (failed?.status === "rejected") throw failed.reason;
    const servers = Object.fromEntries(names.map((name, index) => [name, started[index]]));
    await body(servers as Record<Names, Started>);
  } finally {
    await Promise.all(started.map((server) => server.stop()));
  }
}

type Seen = {
  status: number;
  type: string | null;
  robots: string | null;
  cache: string | null;
  allow: string | null;
  body: string;
};
/**
 * One request whose target is sent exactly as written — `fetch` resolves dot
 * segments and drops a fragment before it sends — and no body is stated.
 * Returns the whole answer too: no header of it may carry a key either.
 */
function ask(
  port: number,
  target: string,
  method = "GET",
  headers: Record<string, string> = {},
): Promise<Seen & { raw: string }> {
  return new Promise((resolve, reject) => {
    const within = answerWithin.get(port);
    assert.notEqual(within, undefined, `no started server on port ${port}`);
    const socket = (within as AnswerWithin)(connect(port, "127.0.0.1"), method, target);
    const chunks: Buffer[] = [];
    socket.on("error", reject);
    socket.on("data", (chunk) => chunks.push(chunk));
    socket.on("close", () => {
      const raw = Buffer.concat(chunks).toString("latin1");
      const split = raw.indexOf("\r\n\r\n");
      const head = split === -1 ? raw : raw.slice(0, split);
      const [statusLine = "", ...lines] = head.split("\r\n");
      const header = (name: string) => {
        const line = lines.find((entry) => entry.toLowerCase().startsWith(`${name}:`));
        return line === undefined ? null : line.slice(name.length + 1).trim();
      };
      const payload = split === -1 ? "" : raw.slice(split + 4);
      resolve({
        status: Number(statusLine.split(" ")[1] ?? 0),
        type: header("content-type"),
        robots: header("x-robots-tag"),
        cache: header("cache-control"),
        allow: header("allow"),
        body: header("transfer-encoding") === "chunked" ? unchunked(payload) : payload,
        raw,
      });
    });
    const sent = { Host: "docs.test", Connection: "close", ...headers };
    const head = Object.entries(sent).map(([name, value]) => `${name}: ${value}\r\n`);
    socket.write(`${method} ${target} HTTP/1.1\r\n${head.join("")}\r\n`);
  });
}
/** The body a chunked payload carries. */
function unchunked(payload: string): string {
  let body = "";
  for (let at = 0; at < payload.length; ) {
    const lineEnd = payload.indexOf("\r\n", at);
    const size = Number.parseInt(payload.slice(at, lineEnd), 16);
    if (lineEnd === -1 || !(size > 0)) break;
    body += payload.slice(lineEnd + 2, lineEnd + 2 + size);
    at = lineEnd + 2 + size + 2;
  }
  return body;
}
const seen = ({ raw: _raw, ...answer }: Seen & { raw: string }): Seen => answer;

const SERVED = (key: string): Seen => ({
  status: 200,
  type: PLAIN,
  robots: "noindex",
  cache: "private, no-store",
  allow: null,
  body: key,
});
const GONE: Seen = {
  status: 404,
  type: null,
  robots: "noindex",
  cache: "private, no-store",
  allow: null,
  body: "",
};

/** The answer depends on no host a request names. */
const FORWARDED: Record<string, string>[] = [
  {},
  { Host: "other.test", "X-Forwarded-Host": "other.test" },
];

/** The retired fixed file on any server: 404 with no body, whatever the method or the query. */
async function retiredIsGone({ port }: Started, label: string) {
  for (const target of [RETIRED, `${RETIRED}?x=1`])
    for (const method of ["GET", "HEAD", "POST", "PUT", "DELETE"])
      assert.deepEqual(seen(await ask(port, target, method)), GONE, `${label} ${method} ${target}`);
}

/**
 * An answer's body with the name it was asked under taken out, whatever its
 * case: a 404 page rendered for the path would carry it, and a cache copied
 * to disk would name its files after it on a disk that may fold case. The
 * settings that stop both (docs/decisions/0256, 0258) are not relied on here.
 */
const withoutName = (body: string, name: string) =>
  body.toLowerCase().replaceAll(name.toLowerCase(), "<name>");

/**
 * A server that holds `key` answers every target that carries it without
 * being its file by itself — 404, no body, whatever the method — so Next is
 * never handed the key: not for a 404 page, a cache or a log line, should
 * any of them come back.
 */
async function carriersStopHere({ port }: Started, key: string, label: string) {
  for (const target of carrying(key))
    for (const method of ["GET", "HEAD", "POST"]) {
      const answer = await ask(port, target, method);
      const at = `${label} ${method} ${target.replaceAll(key, "<key>")}`;
      // Node itself refuses a target it cannot parse, before any listener.
      if (answer.status === 400) assert.equal(answer.raw.includes(key), false, at);
      else assert.deepEqual(seen(answer), GONE, at);
    }
}

/**
 * A target that does not carry the key goes to Next like any unknown path.
 * Next may echo the path it was asked for, so what is held is that the server
 * adds nothing: the answer equals the answer for a same-shaped name it holds
 * no key under, with the name swapped — never 200, never the key file — and
 * the key is nowhere in it.
 */
async function strangersAreUnknownPaths({ port }: Started, key: string, label: string) {
  // The name a stranger asks under is its target without the slash and the extension.
  const shape = (answer: Seen, target: string) => ({
    status: answer.status,
    type: answer.type,
    body: withoutName(answer.body, target.slice(1, -".txt".length)),
  });
  const unknown = strangers(unheld(key));
  for (const [index, target] of strangers(key).entries())
    for (const method of ["GET", "HEAD"]) {
      const other = unknown[index] as string;
      const answer = await ask(port, target, method);
      const twin = await ask(port, other, method);
      const at = `${label} ${method} ${other}`;
      assert.notEqual(answer.status, 200, at);
      assert.notEqual(answer.type, PLAIN, at);
      assert.deepEqual(shape(answer, target), shape(twin, other), at);
      assert.equal(answer.raw.includes(key), false, at);
      assert.equal(twin.raw.includes(key), false, at);
    }
}

/**
 * No held key is in anything the process — the server or Next under it —
 * wrote to stdout or stderr, nor in the name or the content of anything Next
 * kept on disk, if it kept anything. Next would write its cache after it has
 * answered, so the disk is read once that has had time to happen.
 */
async function wroteNoKey({ output }: Started, label: string) {
  await wait(500);
  for (const held of HELD) assert.equal(output().includes(held), false, label);
  if (!existsSync(ROUTE_CACHE)) return;
  for (const entry of readdirSync(ROUTE_CACHE, { recursive: true, withFileTypes: true })) {
    const path = join(entry.parentPath, entry.name);
    for (const held of HELD) {
      assert.equal(path.includes(held), false, `${label}: a cache entry is named after a key`);
      if (entry.isFile())
        assert.equal(
          readFileSync(path, "latin1").includes(held),
          false,
          `${label}: a cache entry holds a key`,
        );
    }
  }
}

test("production with a key: the key file is /<key>.txt and nothing else, and the retired file is gone", async () => {
  await withServers(
    {
      keyed: { key: ` ${KEY}\n` },
      short: { key: SHORT_KEY, deployment: "production" },
      long: { key: LONG_KEY, deployment: "production", railway: "production" },
    },
    async (servers) => {
      for (const [name, key] of [
        ["keyed", KEY],
        ["short", SHORT_KEY],
        ["long", LONG_KEY],
      ] as const) {
        const server = servers[name];
        const { port } = server;
        const missing = await ask(port, "/no-such-root-file-probe.txt");
        assert.notEqual(missing.status, 200);
        for (const target of [`/${key}.txt`, `/${key}.txt?x=1`, `/${key}.txt?key=${OTHER_KEY}`]) {
          for (const headers of FORWARDED) {
            const label = `${name} ${target} ${JSON.stringify(headers)}`;
            assert.deepEqual(seen(await ask(port, target, "GET", headers)), SERVED(key), label);
            assert.deepEqual(
              seen(await ask(port, target, "HEAD", headers)),
              { ...SERVED(key), body: "" },
              label,
            );
            // No body is stated: the method alone is refused.
            for (const method of ["POST", "PUT", "DELETE"])
              assert.deepEqual(
                seen(await ask(port, target, method, headers)),
                { ...GONE, status: 405, allow: "GET, HEAD" },
                `${label} ${method}`,
              );
          }
        }
        // A request that states a body is refused by the gate before either answer.
        for (const target of [`/${key}.txt`, RETIRED])
          for (const method of ["POST", "GET"]) {
            const refused = await ask(port, target, method, { "Content-Length": "1" });
            assert.equal(refused.status, 413, `${name} ${method} ${target}`);
            assert.equal(refused.body, "", `${name} ${method} ${target}`);
          }
        await retiredIsGone(server, name);
        await carriersStopHere(server, key, name);
        await strangersAreUnknownPaths(server, key, name);
        // Another key's name is no file here.
        const others = await ask(port, `/${OTHER_KEY}.txt`);
        assert.notEqual(others.status, 200, name);
        assert.equal(others.raw.includes(key), false, name);
        await wroteNoKey(server, name);
      }
    },
  );
});

test("a deployment that is not production has no key file whatever its key, and the retired file is gone there too", async () => {
  await withServers(
    {
      pullRequest: { key: KEY, deployment: "production", railway: "pr-owned" },
      railwayOnly: { key: KEY, railway: "pr-owned" },
      development: { key: KEY, deployment: "development", railway: "production" },
      unknown: { key: KEY, deployment: "unknown", railway: "production" },
      noKey: { deployment: "development" },
      stem: { key: STEM, deployment: "development" },
    },
    async (servers) => {
      for (const [name, server] of Object.entries(servers)) {
        const { port } = server;
        const missing = await ask(port, "/no-such-root-file-probe.txt");
        assert.notEqual(missing.status, 200, name);
        if (name === "noKey" || name === "stem") {
          // No key is held: a key-shaped name is an unknown root file like any
          // other. (Not a name another server here holds: were Next to keep
          // the page it answers with, a case-insensitive disk would hand it
          // back for that server's case-swapped stranger.)
          for (const method of ["GET", "HEAD"]) {
            const answer = await ask(port, `/${OTHER_KEY}.txt`, method);
            assert.equal(answer.status, missing.status, `${name} ${method}`);
            assert.equal(answer.type, missing.type, `${name} ${method}`);
            assert.equal(answer.robots, "noindex", `${name} ${method}`);
            assert.notEqual(answer.type, PLAIN, `${name} ${method}`);
          }
        } else {
          // A key is held and this is not production: its own file name is no
          // file, answered here like every other target that carries the key.
          for (const target of [`/${KEY}.txt`, `/${KEY}.txt?x=1`])
            for (const method of ["GET", "HEAD", "POST"])
              assert.deepEqual(seen(await ask(port, target, method)), GONE, `${name} ${method}`);
          await carriersStopHere(server, KEY, name);
          await strangersAreUnknownPaths(server, KEY, name);
        }
        await retiredIsGone(server, name);
        await wroteNoKey(server, name);
      }
    },
  );
});

test("production with no key, or with a value that is not one, has no key file and says so by the variable's name alone", async () => {
  const seven = "pLanTed";
  const tooLong = "P".repeat(129);
  const underscored = "planted_value-that-is-not-a-key";
  await withServers(
    {
      absent: {},
      empty: { key: "" },
      blank: { key: " \n" },
      seven: { key: seven },
      tooLong: { key: tooLong },
      underscored: { key: underscored },
      stem: { key: STEM },
    },
    async (servers) => {
      const named: Record<keyof typeof servers, string | null> = {
        absent: null,
        empty: null,
        blank: null,
        seven,
        tooLong,
        underscored,
        stem: STEM,
      };
      for (const name of Object.keys(named) as (keyof typeof named)[]) {
        const server = servers[name];
        const value = named[name];
        for (const stemOfPath of [OTHER_KEY, "a1b2c3d4", ...(value === null ? [] : [value])])
          for (const method of ["GET", "HEAD"]) {
            const answer = await ask(server.port, `/${stemOfPath}.txt`, method);
            if (stemOfPath === STEM) assert.deepEqual(seen(answer), GONE, name);
            else assert.notEqual(answer.status, 200, `${name} ${method} /${stemOfPath}.txt`);
            assert.notEqual(answer.type, PLAIN, `${name} ${method} /${stemOfPath}.txt`);
          }
        await retiredIsGone(server, name);
        const lines = server
          .output()
          .split("\n")
          .filter((line) => line.includes("MW_DOCS_INDEXNOW_KEY"));
        assert.deepEqual(
          lines,
          value === null
            ? []
            : [
                "[docs] MW_DOCS_INDEXNOW_KEY is not an IndexNow key a host may serve; there is no key file",
              ],
          name,
        );
        // The value itself is never written.
        if (value !== null) assert.equal(server.output().includes(value), false, name);
        assert.equal(server.output().includes(STEM), false, name);
        await wroteNoKey(server, name);
      }
    },
  );
});

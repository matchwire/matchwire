import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { readdirSync, readFileSync } from "node:fs";
import { connect } from "node:net";
import { dirname, join } from "node:path";
import { after, before, describe, test } from "node:test";
import { setTimeout as wait } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import {
  buildIdOf,
  buildNamesOf,
  LATE_SUFFIXES,
  nextOwnNamesOf,
  ROUTER_PREFETCH_HEADERS,
  readingsOf,
  spellingsOf,
  wrappingsOf,
} from "./spelled-names.mts";
import {
  type AnswerWithin,
  LOOPBACK_SERVER_ARGS,
  listeningOrigin,
  spawnTestServer,
  withoutLateStartupLine,
} from "./test-server.mts";
import { unknownPaths } from "./unknown-paths.mts";

/**
 * The real `server.mts` over the build, asked raw targets: for a page it
 * built, a path it has no page for, a name no file can have and the image
 * endpoint, it adds no file under `.next` and writes nothing to stdout or
 * stderr (docs/decisions/0256). Nor does it for what Next is not handed: a
 * target that is not a path, a path whose percent escapes do not read, a
 * path that names an output of the build only once decoded, a path that asks
 * for an output Next added itself, a `POST` Next would take for a server
 * action, a method Next does not support, `OPTIONS` on any path — and for a
 * request that is handed on without a header it carried, the one of a data
 * prefetch (docs/decisions/0259) — and for a request under a condition for
 * reading, which Next answers 304 where the condition matches the answer's
 * validator, a path with no page included. What is held is the
 * outcome — the walked directory and the two streams — never the spelling of
 * a Next setting or of a line.
 */

const DOCS_ROOT = join(dirname(fileURLToPath(import.meta.url)), "..");
const NEXT_DIR = join(DOCS_ROOT, ".next");
/** In every name this run asks for, so a file or a line it caused can be told from another's. */
const MARK = `writesnothing${randomBytes(6).toString("hex")}`;
/** Next writes what it rendered after it has answered. */
const SETTLE_MS = 1_000;

let port = 0;
let stdout = "";
let stderr = "";
let stop: (() => Promise<void>) | undefined;
let answerWithin: AnswerWithin | undefined;

/** Every path under `.next`, files and directories alike. */
const walked = () => (readdirSync(NEXT_DIR, { recursive: true }) as string[]).sort();

/** A request line and the headers after `Host`, each ending in CRLF; a bare target is a GET. */
type Asked = string | { method: string; target: string; headers?: string };

/** One request with the target exactly as given; the status of the answer. */
function ask(asked: Asked): Promise<number> {
  const {
    method,
    target,
    headers = "",
  } = typeof asked === "string" ? { method: "GET", target: asked } : asked;
  return new Promise((resolve, reject) => {
    assert.notEqual(answerWithin, undefined, "no started server");
    const socket = (answerWithin as AnswerWithin)(
      connect({ port, host: "127.0.0.1" }),
      method,
      target,
    );
    let received = "";
    socket.on("data", (chunk: Buffer) => {
      received += chunk.toString("latin1");
    });
    socket.once("error", reject);
    socket.once("close", () => {
      const status = /^HTTP\/1\.1 (\d{3}) /.exec(received);
      if (status === null) reject(new Error(`no answer to ${method} ${target}`));
      else resolve(Number(status[1]));
    });
    socket.write(
      `${method} ${target} HTTP/1.1\r\nHost: 127.0.0.1:${port}\r\nConnection: close\r\n${headers}\r\n`,
    );
  });
}

type Answered = { target: Asked; status: number };

/** `targets` with the status each was answered, asked a few at a time. */
async function askAll(targets: Asked[]): Promise<Answered[]> {
  const answered: Answered[] = [];
  for (let at = 0; at < targets.length; at += 10)
    answered.push(
      ...(await Promise.all(
        targets.slice(at, at + 10).map(async (target) => ({ target, status: await ask(target) })),
      )),
    );
  return answered;
}

/**
 * Asks `targets` and holds that the server kept nothing of them: the paths
 * under `.next` are the ones that were there before, none is named after this
 * run, and neither stream grew — stdout read without the line the start may
 * still write.
 */
async function leavesNothing(targets: Asked[]): Promise<Answered[]> {
  const before = {
    paths: walked(),
    stdout: withoutLateStartupLine(stdout).length,
    stderr: stderr.length,
  };
  const answered = await askAll(targets);
  await wait(SETTLE_MS);
  const paths = walked();
  const had = new Set(before.paths);
  const has = new Set(paths);
  assert.deepEqual(
    {
      added: paths.filter((path) => !had.has(path)).slice(0, 12),
      removed: before.paths.filter((path) => !has.has(path)).slice(0, 12),
      named: paths.filter((path) => path.includes(MARK)).slice(0, 12),
    },
    { added: [], removed: [], named: [] },
    "the paths under .next changed",
  );
  assert.equal(withoutLateStartupLine(stdout).slice(before.stdout), "", "stdout grew");
  assert.equal(stderr.slice(before.stderr), "", "stderr grew");
  return answered;
}

const all = (answered: Answered[], status: number) =>
  assert.deepEqual(
    answered.filter((answer) => answer.status !== status),
    [],
    `every answer is ${status}`,
  );

describe("the production server adds no file and no line for the paths it is asked", () => {
  before(async () => {
    const env: NodeJS.ProcessEnv = { ...process.env, NEXT_TELEMETRY_DISABLED: "1" };
    // A key would have the server answer some targets itself, before Next.
    delete env.MW_DOCS_INDEXNOW_KEY;
    const owned = spawnTestServer(
      process.execPath,
      ["--experimental-strip-types", join(DOCS_ROOT, "server.mts"), ...LOOPBACK_SERVER_ARGS],
      { cwd: DOCS_ROOT, env },
    );
    stop = owned.stop;
    answerWithin = owned.answerWithin;
    await owned.spawned;
    owned.child.stdout?.on("data", (chunk: Buffer) => {
      stdout += String(chunk);
    });
    owned.child.stderr?.on("data", (chunk: Buffer) => {
      stderr += String(chunk);
    });
    const origin = await listeningOrigin(owned.child, () => stdout + stderr);
    port = Number(new URL(origin).port);
  });
  after(async () => {
    await stop?.();
  });

  // First: by default Next copies a built page beside the build the first time it serves it.
  test("pages that exist, asked for the first time", async () => {
    all(await leavesNothing(["/", "/docs", "/docs/mcp", "/ja/docs/faq", "/ja/docs", "/ja"]), 200);
  });

  test("a hundred unknown paths at the root", async () => {
    const targets = Array.from({ length: 100 }, (_, index) =>
      index % 2 === 0 ? `/${MARK}-root-${index}.txt` : `/${MARK}-root-${index}`,
    );
    all(await leavesNothing(targets), 404);
  });

  test("an unknown path under every page shape of the build", async () => {
    const manifest = JSON.parse(readFileSync(join(NEXT_DIR, "routes-manifest.json"), "utf8")) as {
      dynamicRoutes: { page: string }[];
    };
    const pages = manifest.dynamicRoutes.map((route) => route.page);
    // The three the build had when this was written; a manifest that names fewer was misread.
    assert.equal(pages.length >= 3, true, `the manifest names ${pages.length} page shapes`);
    const targets = [
      ...pages.flatMap((page, index) => unknownPaths(page, `${MARK}-shape${index}`)),
      // The default language is served without its prefix.
      `/docs/${MARK}-default`,
      `/docs/mcp/${MARK}-default-tool`,
      // A tool's page has no shape of its own for the manifest to name.
      `/ja/docs/mcp/${MARK}-tool`,
      `/docs/${MARK}-default/deeper`,
      // No page shape at all.
      `/${MARK}-none/y/z`,
    ];
    assert.equal(new Set(targets).size, targets.length);
    all(await leavesNothing(targets), 404);
  });

  test("a path with no page, a page and a path that is sent on, asked with the header of a data prefetch", async () => {
    const forms = [
      "x-middleware-prefetch: 1\r\n",
      "X-Middleware-Prefetch: 0\r\n",
      "x-middleware-prefetch:\r\n",
      "x-middleware-prefetch: 1\r\nx-nextjs-data: 1\r\n",
    ];
    const under = (targets: string[]) =>
      ["GET", "HEAD"].flatMap((method) =>
        forms.flatMap((headers) => targets.map((target) => ({ method, target, headers }))),
      );
    all(
      await leavesNothing(
        under([
          `/${MARK}-prefetch`,
          `/${MARK}-prefetch.txt`,
          `/docs/${MARK}-prefetch`,
          `/ja/docs/${MARK}-prefetch`,
          `/docs/mcp/${MARK}_prefetch`,
          `/schema/${MARK}-prefetch/1`,
          `/${MARK}-prefetch/y/z`,
        ]),
      ),
      404,
    );
    all(await leavesNothing(under(["/", "/docs", "/docs/mcp", "/ja/docs/faq"])), 200);
    all(await leavesNothing(under(["/ja/docs", "/ja"])), 200);
  });

  test("a path with no page, a page and a language's root, asked under a condition for reading", async () => {
    const under = (headers: string, targets: string[]) =>
      ["GET", "HEAD"].flatMap((method) => targets.map((target) => ({ method, target, headers })));
    const unknown = [
      `/${MARK}-condition`,
      `/${MARK}-condition.txt`,
      `/docs/${MARK}-condition`,
      `/ja/docs/${MARK}-condition`,
      `/docs/mcp/${MARK}_condition`,
      `/${MARK}-condition/y/z`,
    ];
    // Any version matches the validator of the build's 404: Next answers "not changed".
    all(await leavesNothing(under("If-None-Match: *\r\n", unknown)), 304);
    for (const headers of [
      'If-None-Match: "zzz"\r\n',
      `If-Modified-Since: ${new Date(0).toUTCString()}\r\n`,
      "If-None-Match: *\r\nCache-Control: no-cache\r\n",
    ])
      all(await leavesNothing(under(headers, unknown)), 404);
    // A route handler's own 404 has no validator.
    all(await leavesNothing(under("If-None-Match: *\r\n", [`/schema/${MARK}-condition/1`])), 404);
    const pages = ["/", "/docs", "/docs/mcp", "/ja/docs/faq"];
    all(await leavesNothing(under("If-None-Match: *\r\n", [...pages, "/ja"])), 304);
    all(await leavesNothing(under('If-None-Match: "zzz"\r\n', pages)), 200);
    all(await leavesNothing(under('If-None-Match: "zzz"\r\n', ["/ja"])), 200);
  });

  test("names that cannot be a file", async () => {
    const targets = [`/${MARK}-nul%00.txt`, `/${MARK}-long-${"a".repeat(300)}.txt`];
    all(await leavesNothing(targets), 404);
  });

  test("the image endpoint fetches nothing", async () => {
    const answered = await leavesNothing([
      `/_next/image?url=%2F${MARK}-image.png&w=640&q=75`,
      "/_next/image?url=%2Ffavicon.ico&w=640&q=75",
      `/_next/image?url=${encodeURIComponent(`https://${MARK}.example.com/a.png`)}&w=640&q=75`,
    ]);
    assert.deepEqual(
      answered.filter((answer) => answer.status === 200),
      [],
      "no image answer is 200",
    );
  });

  test("targets that are not a path", async () => {
    const answered = await leavesNothing([
      // Absolute URLs that do not parse; Next's error for one carries it whole.
      `http://[${MARK}/x`,
      `http://${MARK}:99999/`,
      "http://",
      // One that parses used to be answered with a redirect to itself.
      `http://${MARK}.example.com/docs`,
      "*",
      `*${MARK}`,
      { method: "OPTIONS", target: "*" },
      { method: "OPTIONS", target: `*${MARK}` },
    ]);
    all(answered, 400);
  });

  test("paths whose percent escapes do not read", async () => {
    const answered = await leavesNothing([
      "/%",
      "/docs/%ZZ",
      `/${MARK}%E0%A4%A`,
      `/${MARK}%ff%fe`,
      `/ja/docs/${MARK}%ZZ`,
      `/schema/${MARK}%E0/1`,
      `/_next/static/${MARK}%`,
      `/${MARK}.txt%E0`,
      { method: "HEAD", target: `/${MARK}%ZZ` },
      { method: "OPTIONS", target: `/${MARK}%ZZ` },
      { method: "POST", target: `/${MARK}%ZZ`, headers: `Next-Action: ${MARK}\r\n` },
    ]);
    all(answered, 400);
  });

  test("paths that name an output of the build only once decoded", async () => {
    const names = buildNamesOf(NEXT_DIR);
    assert.equal(names.length >= 10, true, `the build names ${names.length} outputs`);
    const spellings = names.flatMap((name, index) => spellingsOf(name, 3259 + index, 2));
    assert.equal(spellings.length >= names.length * 3, true, `${spellings.length} spellings`);
    const answered = await leavesNothing([
      ...spellings,
      // The same path behind a dot segment and inside the data route's wrapper.
      ...wrappingsOf("/%5Blang%5D", buildIdOf(NEXT_DIR)),
      ...wrappingsOf(`/%72obots.txt?${MARK}`, buildIdOf(NEXT_DIR)).slice(0, 5),
      // Behind the suffixes Next takes off late, under the headers its router sends:
      // Next answered some of these 500 with a line, and wrote nothing for others.
      ...LATE_SUFFIXES.flatMap((suffix) =>
        ROUTER_PREFETCH_HEADERS.flatMap((headers) =>
          ["/%5Blang%5D/docs/%5B%5B...slug%5D%5D", "/[lang]/docs/[[...slug]%5D"].map(
            (spelling) => ({
              method: "GET",
              target: `${spelling}${suffix}?${MARK}`,
              headers,
            }),
          ),
        ),
      ),
      // Next wrote the target for these, with what followed the path.
      `/%5Blang%5D?${MARK}`,
      `/%72obots.txt?${MARK}`,
      { method: "HEAD", target: `/%5Blang%5D?${MARK}` },
      { method: "OPTIONS", target: `/%5Blang%5D?${MARK}` },
      { method: "POST", target: `/%5Blang%5D?${MARK}`, headers: `Next-Action: ${MARK}\r\n` },
    ]);
    all(answered, 400);
  });

  test("paths that ask for an output Next added itself", async () => {
    const own = nextOwnNamesOf(NEXT_DIR, join(DOCS_ROOT, "app"));
    assert.notEqual(own.length, 0);
    const answered = await leavesNothing(
      own.flatMap((name) => [
        ...readingsOf(name, buildIdOf(NEXT_DIR)),
        `${name}?${MARK}`,
        `${name}.rsc?${MARK}`,
        { method: "HEAD", target: `${name}?${MARK}` },
        { method: "OPTIONS", target: `${name}?${MARK}` },
        { method: "POST", target: `${name}?${MARK}`, headers: `Next-Action: ${MARK}\r\n` },
        { method: "GET", target: `${name}.rsc`, headers: "rsc: 1\r\n" },
      ]),
    );
    all(answered, 400);
  });

  test("a POST Next would take for a server action, a method it does not support, and OPTIONS", async () => {
    const paths = ["/", "/docs", `/${MARK}-action`];
    const actions = [
      `Next-Action: ${MARK}\r\n`,
      // The shape of an action's id: Next looks this one up and names it.
      `Next-Action: 40${"ab".repeat(20)}\r\n`,
      "Content-Type: multipart/form-data\r\n",
      `Content-Type: multipart/form-data; boundary=${MARK}\r\n`,
      `Content-Length: 0\r\nNext-Action: ${MARK}\r\n`,
    ];
    const answered = await leavesNothing([
      ...paths.flatMap((target) => actions.map((headers) => ({ method: "POST", target, headers }))),
      ...["/docs", `/${MARK}-trace`, "/api/search"].map((target) => ({ method: "TRACE", target })),
      // A page, a path with no page, two handlers, a metadata file, and files Next sends from disk.
      ...[
        "/docs",
        `/${MARK}-options`,
        "/api/search",
        "/schema/candidate-profile/1",
        "/robots.txt",
        "/mcp-tools.json",
        `/_next/static/${buildIdOf(NEXT_DIR)}/_ssgManifest.js`,
        `/_next/static/${MARK}.js`,
      ].flatMap((target) => [
        { method: "OPTIONS", target },
        {
          method: "OPTIONS",
          target,
          headers: "Origin: https://example.com\r\nAccess-Control-Request-Method: GET\r\n",
        },
      ]),
    ]);
    all(answered, 405);
  });

  // Last: over everything asked above.
  test("stderr stayed empty and no line names this run", () => {
    assert.equal(stderr, "");
    assert.equal(stdout.includes(MARK), false);
  });
});

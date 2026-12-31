import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { readdirSync, readFileSync, statSync } from "node:fs";
import { connect } from "node:net";
import { dirname, join } from "node:path";
import { after, before, describe, test } from "node:test";
import { fileURLToPath } from "node:url";
import {
  type AnswerWithin,
  LOOPBACK_SERVER_ARGS,
  listeningOrigin,
  spawnTestServer,
  withoutLateStartupLine,
} from "./test-server.mts";

/**
 * The files Next sends from disk, asked every way a file can be asked
 * (docs/decisions/0259): the real `server.mts` over the build answers none
 * of it with a failure. The files are found by walking `.next/static` and
 * `public/`, never listed; each is asked with `GET`, `HEAD` and `OPTIONS`
 * under every header a file's sender reads, as it is named and under other
 * spellings that reach the same file. What is held is the answer alone: no
 * function of the server's is called here, and no path is read the way the
 * server or Next reads one.
 */

const DOCS_ROOT = join(dirname(fileURLToPath(import.meta.url)), "..");
const NEXT_DIR = join(DOCS_ROOT, ".next");
const BUILD_ID = readFileSync(join(NEXT_DIR, "BUILD_ID"), "utf8").trim();
const IMMUTABLE = "public, max-age=31536000, immutable";

interface DiskFile {
  /** The path the file is asked under. */
  path: string;
  size: number;
  /** The SHA-256 of its bytes on disk. */
  hash: string;
  /** Whether the build made it, under `.next/static`. */
  built: boolean;
}

const hashOf = (bytes: Buffer) => createHash("sha256").update(bytes).digest("hex");

/** Every file under `directory`, as a path below `prefix`. */
function filesUnder(directory: string, prefix: string, built: boolean): DiskFile[] {
  return (readdirSync(directory, { recursive: true }) as string[])
    .map((relative) => ({ relative, stat: statSync(join(directory, relative)) }))
    .filter(({ stat }) => stat.isFile())
    .map(({ relative, stat }) => ({
      path: `${prefix}/${relative.split(/[\\/]/).map(encodeURIComponent).join("/")}`,
      size: stat.size,
      hash: hashOf(readFileSync(join(directory, relative))),
      built,
    }))
    .sort((a, b) => (a.path < b.path ? -1 : 1));
}

const BUILT_FILES = filesUnder(join(NEXT_DIR, "static"), "/_next/static", true);
const PUBLIC_FILES = filesUnder(join(DOCS_ROOT, "public"), "", false);
const FILES = [...BUILT_FILES, ...PUBLIC_FILES];

const METHODS = ["GET", "HEAD", "OPTIONS"];
const PAST = new Date(0).toUTCString();
const FUTURE = new Date(Date.now() + 24 * 60 * 60 * 1_000).toUTCString();

/**
 * What a request carries beside its target, for a file whose `ETag` is
 * `etag`: the headers a file's sender reads, in the forms it answers
 * differently.
 */
const carried = (etag: string): string[] => [
  "",
  // A range no file holds, one that does not read, one a file holds.
  "Range: bytes=999999999-\r\n",
  "Range: bytes=abc\r\n",
  "Range: bytes=0-9\r\n",
  "Range: bytes=-5\r\n",
  "Range: bytes=0-1,3-4\r\n",
  "Range: items=0-5\r\n",
  "rAnGe: bytes=999999999-\r\n",
  "Range: bytes=0-9\r\nRange: bytes=999999999-\r\n",
  // A condition for writing: one that fails, quoted, any, the file's own.
  "If-Match: x\r\n",
  'If-Match: "x"\r\n',
  "If-Match: *\r\n",
  `If-Match: ${etag}\r\n`,
  "IF-MATCH: x\r\n",
  `If-Unmodified-Since: ${PAST}\r\n`,
  `If-Unmodified-Since: ${FUTURE}\r\n`,
  "If-Unmodified-Since: yesterday\r\n",
  "If-Match: x\r\nRange: bytes=999999999-\r\n",
  // A range under a condition that holds, that fails, and the condition alone.
  `If-Range: ${etag}\r\nRange: bytes=999999999-\r\n`,
  'If-Range: "x"\r\nRange: bytes=999999999-\r\n',
  `If-Range: ${etag}\r\nRange: bytes=0-9\r\n`,
  `If-Range: ${etag}\r\n`,
  'If-Range: "x"\r\n',
  `If-Range: ${PAST}\r\n`,
  // The conditions for reading.
  `If-None-Match: ${etag}\r\n`,
  "If-None-Match: *\r\n",
  'If-None-Match: "x"\r\n',
  `If-Modified-Since: ${FUTURE}\r\n`,
  `If-Modified-Since: ${PAST}\r\n`,
  `If-None-Match: ${etag}\r\nRange: bytes=999999999-\r\n`,
];
const CARRIED_FORMS = carried('"x"').length;

/** `path` with the first character of its last segment written as an escape. */
function escaped(path: string): string {
  const at = path.lastIndexOf("/") + 1;
  const first = path.codePointAt(at) as number;
  assert.equal(first < 0x80 && path[at] !== "%", true, `${path} begins its name plainly`);
  return `${path.slice(0, at)}%${first.toString(16).toUpperCase().padStart(2, "0")}${path.slice(at + 1)}`;
}

/** Other spellings of a file's path, by the name of what is done to it. */
const SPELLINGS: Record<string, (file: DiskFile) => string[]> = {
  "an escape in the name": ({ path }) => [escaped(path)],
  "behind a dot segment": ({ path }) => [`/x/..${path}`],
  "inside the data route's wrapper": ({ path }) => [`/_next/data/${BUILD_ID}${path}.json`],
  "before a flight suffix": ({ path, built }) => (built ? [] : [`${path}.rsc`]),
};

interface Answer {
  status: number;
  /** Header names in lower case. */
  headers: Record<string, string>;
  /** The body's length in bytes. */
  length: number;
  /** The SHA-256 of the body. */
  hash: string;
}

let port = 0;
let stdout = "";
let stderr = "";
let quiet = "";
let stop: (() => Promise<void>) | undefined;
let answerWithin: AnswerWithin | undefined;

/** One request over a raw socket, written exactly as given; `null` when the server closed without an answer. */
function ask(method: string, target: string, headers = ""): Promise<Answer | null> {
  return new Promise((resolve, reject) => {
    assert.notEqual(answerWithin, undefined, "no started server");
    const socket = (answerWithin as AnswerWithin)(
      connect({ port, host: "127.0.0.1" }),
      method,
      target,
    );
    const chunks: Buffer[] = [];
    socket.on("data", (chunk: Buffer) => chunks.push(chunk));
    socket.once("error", reject);
    socket.once("close", () => {
      const received = Buffer.concat(chunks);
      const headEnd = received.indexOf("\r\n\r\n");
      const head = received.subarray(0, Math.max(headEnd, 0)).toString("latin1");
      const status = /^HTTP\/1\.1 (\d{3}) /.exec(head);
      if (status === null) return resolve(null);
      const pairs = head
        .split("\r\n")
        .slice(1)
        .map((line) => [
          line.slice(0, line.indexOf(":")).toLowerCase(),
          line.slice(line.indexOf(":") + 2),
        ]);
      resolve({
        status: Number(status[1]),
        headers: Object.fromEntries(pairs),
        length: received.length - headEnd - 4,
        hash: hashOf(received.subarray(headEnd + 4)),
      });
    });
    socket.write(
      `${method} ${target} HTTP/1.1\r\nHost: 127.0.0.1:${port}\r\nConnection: close\r\n${headers}\r\n`,
    );
  });
}

interface Asked {
  method: string;
  target: string;
  headers: string;
}

/** Every one of `asked`, ten at a time, with its answer. */
async function answers(asked: Asked[]): Promise<(Asked & { answer: Answer | null })[]> {
  const answered: (Asked & { answer: Answer | null })[] = [];
  for (let at = 0; at < asked.length; at += 10)
    answered.push(
      ...(await Promise.all(
        asked.slice(at, at + 10).map(async (request) => ({
          ...request,
          answer: await ask(request.method, request.target, request.headers),
        })),
      )),
    );
  return answered;
}

/** The `ETag` each file is answered with, asked once. */
const etags = new Map<string, string>();

/** Every method under everything carried, for each of `targets` of `file`. */
const everyWay = (file: DiskFile, targets: string[]): Asked[] =>
  targets.flatMap((target) =>
    METHODS.flatMap((method) =>
      carried(etags.get(file.path) as string).map((headers) => ({ method, target, headers })),
    ),
  );

/** Every OPTIONS is the server's refusal; every other answer is the file or "not changed". */
function heldStatuses(answered: (Asked & { answer: Answer | null })[], what: string) {
  const statuses = (method: string) =>
    [...new Set(answered.filter((a) => a.method === method).map((a) => a.answer?.status))].sort();
  assert.deepEqual(statuses("OPTIONS"), [405], what);
  assert.deepEqual(statuses("GET"), [200, 304], what);
  assert.deepEqual(statuses("HEAD"), [200, 304], what);
}

/** The ones answered with a failure, or not at all. */
const failures = (answered: (Asked & { answer: Answer | null })[]) =>
  answered
    .filter(({ answer }) => answer === null || answer.status >= 500)
    .map(({ method, target, headers, answer }) => ({
      asked: `${method} ${target} ${JSON.stringify(headers)}`,
      status: answer?.status,
    }));

describe("the files Next sends from disk, over the production server", () => {
  before(async () => {
    const env: NodeJS.ProcessEnv = {
      ...process.env,
      NEXT_TELEMETRY_DISABLED: "1",
      MW_DEPLOYMENT_ENV: "production",
    };
    delete env.RAILWAY_ENVIRONMENT_NAME;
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
    port = Number(new URL(await listeningOrigin(owned.child, () => stdout + stderr)).port);
    // The first page render, so nothing a first request writes is taken for a file's.
    assert.equal((await ask("GET", "/docs"))?.status, 200);
    quiet = withoutLateStartupLine(stdout) + stderr;
  });
  after(async () => {
    await stop?.();
  });

  test("the walk finds files, the build's and at least one of public/", () => {
    assert.equal(BUILT_FILES.length >= 10, true, `${BUILT_FILES.length} under .next/static`);
    assert.equal(PUBLIC_FILES.length >= 1, true, `${PUBLIC_FILES.length} under public/`);
    assert.equal(new Set(FILES.map(({ path }) => path)).size, FILES.length);
  });

  test("each file, asked plainly, is the file: its length, the same head for HEAD, a lifetime for the build's", async () => {
    for (const file of FILES) {
      const got = await ask("GET", file.path);
      assert.equal(got?.status, 200, file.path);
      assert.equal(got?.headers["content-length"], String(file.size), file.path);
      assert.equal(got?.length, file.size, file.path);
      assert.equal(got?.hash, file.hash, file.path);
      assert.equal(got?.headers["content-range"], undefined, file.path);
      if (file.built) assert.equal(got?.headers["cache-control"], IMMUTABLE, file.path);
      // Next's to say, and left on the answer though no range is read.
      assert.equal(got?.headers["accept-ranges"], "bytes", file.path);
      const head = await ask("HEAD", file.path);
      assert.equal(head?.status, 200, file.path);
      assert.equal(head?.length, 0, file.path);
      for (const name of ["content-length", "content-type", "etag", "cache-control"])
        assert.equal(head?.headers[name], got?.headers[name], `${file.path}: ${name}`);
      const etag = got?.headers.etag ?? "";
      assert.notEqual(etag, "", file.path);
      etags.set(file.path, etag);
    }
  });

  test("the file's own ETag in If-None-Match is 304", async () => {
    for (const file of FILES)
      for (const method of ["GET", "HEAD"]) {
        const answer = await ask(method, file.path, `If-None-Match: ${etags.get(file.path)}\r\n`);
        assert.equal(answer?.status, 304, `${method} ${file.path}`);
        assert.equal(answer?.length, 0, `${method} ${file.path}`);
      }
  });

  test("any version in If-None-Match is 304 too", async () => {
    for (const file of FILES)
      for (const method of ["GET", "HEAD"]) {
        const answer = await ask(method, file.path, "If-None-Match: *\r\n");
        assert.equal(answer?.status, 304, `${method} ${file.path}`);
        assert.equal(answer?.length, 0, `${method} ${file.path}`);
      }
  });

  test("the build's manifest file, asked the ways that were 500, is refused or sent whole", async () => {
    const manifest = BUILT_FILES.find(({ path }) => path.endsWith("/_ssgManifest.js"));
    assert.notEqual(manifest, undefined, "the build has an _ssgManifest.js");
    const { path, size } = manifest as DiskFile;
    const options = await ask("OPTIONS", path);
    assert.equal(options?.status, 405);
    assert.equal(options?.headers.allow, "GET, HEAD");
    assert.equal(options?.headers["content-length"], "0");
    assert.equal(options?.length, 0);
    const plain = await ask("GET", path);
    for (const method of ["GET", "HEAD"])
      for (const headers of [
        "If-Match: x\r\n",
        "Range: bytes=999999999-\r\n",
        "If-Match: x\r\nRange: bytes=999999999-\r\n",
      ]) {
        const answer = await ask(method, path, headers);
        const what = `${method} ${JSON.stringify(headers)}`;
        assert.equal(answer?.status, 200, what);
        assert.equal(answer?.headers["content-length"], String(size), what);
        assert.equal(answer?.headers.etag, plain?.headers.etag, what);
        assert.equal(answer?.length, method === "GET" ? size : 0, what);
      }
  });

  test("a range a file holds is answered 200 with the whole file, never a part", async () => {
    for (const file of FILES) {
      const answer = await ask("GET", file.path, "Range: bytes=0-9\r\n");
      assert.equal(answer?.status, 200, file.path);
      assert.equal(answer?.headers["content-length"], String(file.size), file.path);
      assert.equal(answer?.headers["content-range"], undefined, file.path);
      assert.equal(answer?.length, file.size, file.path);
      assert.equal(answer?.hash, file.hash, file.path);
    }
  });

  test("no file is answered with a failure, whatever the method and whatever is carried", async () => {
    const asked = FILES.flatMap((file) => everyWay(file, [file.path]));
    assert.equal(
      asked.length >= FILES.length * 3 * 25 && asked.length >= 1_500,
      true,
      `${asked.length} asked`,
    );
    const answered = await answers(asked);
    assert.deepEqual(failures(answered), []);
    heldStatuses(answered, "as it is named");
  });

  test("nor under another spelling, each of which reaches the file it is made for", async () => {
    for (const [kind, spell] of Object.entries(SPELLINGS)) {
      const spelled = FILES.flatMap((file) => spell(file).map((target) => ({ file, target })));
      const asked = FILES.flatMap((file) => everyWay(file, spell(file)));
      assert.equal(asked.length >= 3 * CARRIED_FORMS, true, `${kind}: ${asked.length} asked`);
      const answered = await answers(asked);
      assert.deepEqual(failures(answered), [], kind);
      heldStatuses(answered, kind);
      // The spelling reaches every file it was made for: asked plainly, the file's bytes.
      for (const { file, target } of spelled) {
        const plain = answered.find(
          (a) => a.target === target && a.method === "GET" && a.headers === "",
        );
        assert.equal(plain?.answer?.status, 200, `${kind}: ${target}`);
        assert.equal(plain?.answer?.hash, file.hash, `${kind}: ${target}`);
      }
    }
  });

  test("what is no file answers the same with those headers as without", async () => {
    const targets = [
      "/docs",
      "/ja/docs",
      "/api/search?locale=en&query=match",
      "/api/page-versions",
      "/schema/candidate-profile/1",
      "/robots.txt",
      "/sitemap.xml",
      "/icon.svg",
      "/favicon.ico",
      "/disk-files-no-such-path",
    ];
    // Everything an answer is but the moment it was sent.
    const undated = (answer: Answer | null) =>
      answer && { ...answer, headers: { ...answer.headers, date: undefined } };
    for (const target of targets)
      for (const method of ["GET", "HEAD"]) {
        const plain = await ask(method, target);
        assert.equal((plain?.status ?? 500) < 500, true, `${method} ${target}: ${plain?.status}`);
        for (const headers of [
          "Range: bytes=999999999-\r\n",
          "Range: bytes=0-9\r\n",
          "If-Match: x\r\n",
          `If-Unmodified-Since: ${PAST}\r\n`,
          `Range: bytes=abc\r\nIf-Match: x\r\nIf-Unmodified-Since: ${PAST}\r\n`,
        ])
          assert.deepEqual(
            undated(await ask(method, target, headers)),
            undated(plain),
            `${method} ${target} ${JSON.stringify(headers)}`,
          );
      }
  });

  // Last: over everything asked above.
  test("no request above wrote a line", () => {
    assert.equal(withoutLateStartupLine(stdout) + stderr, quiet);
    assert.equal(stderr, "");
  });
});

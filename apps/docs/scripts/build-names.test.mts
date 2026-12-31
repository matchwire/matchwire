import assert from "node:assert/strict";
import { once } from "node:events";
import {
  cpSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { after, describe, test } from "node:test";
import { fileURLToPath } from "node:url";
import { BUILD_NAME_FILES, NO_BUILD_NAMES_LINE, readBuildNames } from "../lib/build-names.ts";
import { buildNamesOf, nextOwnNamesOf } from "./spelled-names.mts";
import { LOOPBACK_SERVER_ARGS, spawnTestServer } from "./test-server.mts";

/**
 * The names of the build's outputs the production server reads once, when it
 * starts, which of them it takes for Next's own, and that it does not start
 * without them (docs/decisions/0259). The builds that do not read are copies
 * of the two files under a directory this run owns, each with one thing
 * wrong.
 *
 * The page Next shows when the server itself fails is held here as the build
 * leaves it. No request over this build makes Next serve that page — every
 * page is made at build time and no handler throws — so the answer to a real
 * failure is not asked for here.
 */

const DOCS_ROOT = join(dirname(fileURLToPath(import.meta.url)), "..");
const NEXT_DIR = join(DOCS_ROOT, ".next");
const FILES = [BUILD_NAME_FILES.values, BUILD_NAME_FILES.keys];
const OWNED = mkdtempSync(join(tmpdir(), "mw-docs-build-names-"));
after(() => rmSync(OWNED, { recursive: true, force: true }));

/** A working directory whose `.next` holds the build's two files, then `change`d. */
function copyOfTheNames(label: string, change: (nextDir: string) => void): string {
  const cwd = join(OWNED, label);
  for (const file of FILES) {
    mkdirSync(dirname(join(cwd, ".next", file)), { recursive: true });
    cpSync(join(NEXT_DIR, file), join(cwd, ".next", file));
  }
  change(join(cwd, ".next"));
  return cwd;
}

/** Builds whose names do not read: a file gone, or one that is not an object of strings. */
const UNREADABLE_BUILDS: [string, (nextDir: string) => void][] = [
  ...FILES.map((file): [string, (nextDir: string) => void] => [
    `without-${file.replaceAll(/\W/g, "-")}`,
    (nextDir) => rmSync(join(nextDir, file)),
  ]),
  ...FILES.flatMap((file) =>
    (
      [
        ["not-json", "{"],
        ["an-array", '["/x"]'],
        ["null", "null"],
        ["a-string", '"/x"'],
        ["a-value-that-is-no-string", '{"/a": "/a", "/b": 1}'],
      ] as const
    ).map(([what, text]): [string, (nextDir: string) => void] => [
      `${what}-in-${file.replaceAll(/\W/g, "-")}`,
      (nextDir) => writeFileSync(join(nextDir, file), text),
    ]),
  ),
];

describe("the names of the build's outputs", () => {
  test("are the values of the app route manifest and the keys of the pages manifest", () => {
    const names = readBuildNames(NEXT_DIR).all;
    assert.deepEqual([...names].sort(), buildNamesOf(NEXT_DIR));
    // Both files give names: one of each, as the build spells them today.
    assert.equal(names.has("/[lang]"), true);
    assert.equal(names.has("/404"), true);
    assert.deepEqual(
      [
        ...readBuildNames(
          join(
            copyOfTheNames("whole", () => {}),
            ".next",
          ),
        ).all,
      ].sort(),
      buildNamesOf(NEXT_DIR),
    );
  });

  test("the ones taken for Next's own are exactly those no file under app/ answers", () => {
    // Two readings of one set: the server's, from the shape of a name, and
    // the tests', from the files under app/. A release of Next that adds a
    // name of another shape, or an app folder that makes one of this shape,
    // parts them.
    const walked = nextOwnNamesOf(NEXT_DIR, join(DOCS_ROOT, "app"));
    assert.notEqual(walked.length, 0);
    assert.deepEqual([...readBuildNames(NEXT_DIR).nextOwn].sort(), walked);
    // What the server's reading rests on: no pages directory, whose names
    // would be the app's own keys of the pages manifest, and no app folder
    // that spells a leading underscore through an escape, which is routed.
    for (const pages of ["pages", join("src", "pages")])
      assert.equal(existsSync(join(DOCS_ROOT, pages)), false, pages);
    const folders = readdirSync(join(DOCS_ROOT, "app"), { recursive: true, withFileTypes: true })
      .filter((entry) => entry.isDirectory())
      .map((entry) => entry.name);
    assert.notEqual(folders.length, 0);
    assert.deepEqual(
      folders.filter((folder) => /^%5f/i.test(folder)),
      [],
    );
  });

  test("a name is Next's own when it is a key of the pages manifest or holds a segment that begins with an underscore", () => {
    const cwd = copyOfTheNames("made", (nextDir) => {
      writeFileSync(
        join(nextDir, BUILD_NAME_FILES.values),
        JSON.stringify({
          "/a/page": "/a",
          "/_x/page": "/_x",
          "/b/_y/page": "/b/_y",
          "/b/_y/[z]/route": "/b/_y/[z]",
          "/a_b/page": "/a_b",
          "/a/b_/route": "/a/b_",
          "/[_c]/page": "/[_c]",
          "/_[w]/page": "/_[w]",
          "/d/_e.f/route": "/d/_e.f",
        }),
      );
      writeFileSync(
        join(nextDir, BUILD_NAME_FILES.keys),
        JSON.stringify({ "/404": "pages/404.html", "/plain": "pages/plain.html" }),
      );
    });
    const { all, nextOwn } = readBuildNames(join(cwd, ".next"));
    assert.deepEqual([...nextOwn].sort(), [
      "/404",
      "/_[w]",
      "/_x",
      "/b/_y",
      "/b/_y/[z]",
      "/d/_e.f",
      "/plain",
    ]);
    assert.deepEqual([...all].sort(), [
      "/404",
      "/[_c]",
      "/_[w]",
      "/_x",
      "/a",
      "/a/b_",
      "/a_b",
      "/b/_y",
      "/b/_y/[z]",
      "/d/_e.f",
      "/plain",
    ]);
  });

  test("the build still makes the page Next shows when the server fails", () => {
    // Refusing its name from outside takes nothing from the build: the page
    // is there, and the copy Next serves for a failure is the same bytes.
    const failure = readFileSync(join(NEXT_DIR, "server", "pages", "500.html"));
    assert.notEqual(failure.length, 0);
    assert.equal(
      failure.equals(readFileSync(join(NEXT_DIR, "server", "app", "_global-error.html"))),
      true,
    );
  });

  test("do not read when a file is gone or is not an object of strings", () => {
    assert.equal(UNREADABLE_BUILDS.length, 12);
    for (const [label, change] of UNREADABLE_BUILDS)
      assert.throws(
        () => readBuildNames(join(copyOfTheNames(`read-${label}`, change), ".next")),
        label,
      );
    assert.throws(() => readBuildNames(join(OWNED, "no-such-build")));
  });
});

/**
 * The builds the server is started over: one for each way `readBuildNames`
 * fails — a file gone, a file that is not JSON, a JSON value that is not an
 * object of strings — and a file gone for both files, because that failure
 * alone names the file it met. That every one of the twelve fails to read is
 * the test of the reading above; the server's part is the stop that follows.
 */
const STARTED_OVER = new Set([
  ...FILES.map((file) => `without-${file.replaceAll(/\W/g, "-")}`),
  `not-json-in-${BUILD_NAME_FILES.keys.replaceAll(/\W/g, "-")}`,
  `a-value-that-is-no-string-in-${BUILD_NAME_FILES.values.replaceAll(/\W/g, "-")}`,
]);
const STARTED = UNREADABLE_BUILDS.filter(([name]) => STARTED_OVER.has(name));
assert.equal(
  STARTED.length,
  STARTED_OVER.size,
  "a build the server is started over is not one of the twelve",
);

describe("the production server does not start over a build whose names do not read", () => {
  for (const [label, change] of STARTED)
    test(label, async () => {
      const env: NodeJS.ProcessEnv = { ...process.env, NEXT_TELEMETRY_DISABLED: "1" };
      const owned = spawnTestServer(
        process.execPath,
        ["--experimental-strip-types", join(DOCS_ROOT, "server.mts"), ...LOOPBACK_SERVER_ARGS],
        { cwd: copyOfTheNames(`start-${label}`, change), env },
      );
      try {
        await owned.spawned;
        let stdout = "";
        let stderr = "";
        owned.child.stdout?.on("data", (chunk: Buffer) => {
          stdout += String(chunk);
        });
        owned.child.stderr?.on("data", (chunk: Buffer) => {
          stderr += String(chunk);
        });
        const [code, signal] = await once(owned.child, "close", {
          signal: AbortSignal.timeout(60_000),
        });
        assert.deepEqual({ code, signal }, { code: 1, signal: null }, stderr);
        // The one line, whole, and no listener: with `--port 0` the server
        // would otherwise be listening before Next is prepared.
        assert.equal(stderr, `${NO_BUILD_NAMES_LINE}\n`);
        assert.equal(stdout, "");
      } finally {
        await owned.stop();
      }
    });

  test("the development server reads no names: it gets past this stop where there is no build", async () => {
    const cwd = join(OWNED, "dev-without-a-build");
    mkdirSync(cwd);
    const owned = spawnTestServer(
      process.execPath,
      [
        "--experimental-strip-types",
        join(DOCS_ROOT, "server.mts"),
        "--dev",
        ...LOOPBACK_SERVER_ARGS,
      ],
      { cwd, env: { ...process.env, NEXT_TELEMETRY_DISABLED: "1" } },
    );
    try {
      await owned.spawned;
      let stderr = "";
      owned.child.stdout?.resume();
      owned.child.stderr?.on("data", (chunk: Buffer) => {
        stderr += String(chunk);
      });
      // Next ends it for a reason of its own — the directory has no app —
      // and words that itself; the stop for unread names wrote nothing.
      await once(owned.child, "close", { signal: AbortSignal.timeout(60_000) });
      assert.notEqual(stderr, "");
      assert.equal(stderr.includes(NO_BUILD_NAMES_LINE), false, stderr);
    } finally {
      await owned.stop();
    }
  });
});

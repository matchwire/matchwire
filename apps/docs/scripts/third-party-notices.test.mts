import assert from "node:assert/strict";
import { readdirSync, readFileSync, statSync } from "node:fs";
import { request } from "node:http";
import { dirname, join } from "node:path";
import { after, before, describe, test } from "node:test";
import { fileURLToPath } from "node:url";
import { installedManifest, THIRD_PARTY_NOTICES_FILE } from "../lib/third-party-notices-text.ts";
import {
  type AnswerWithin,
  LOOPBACK_SERVER_ARGS,
  listeningOrigin,
  spawnTestServer,
} from "./test-server.mts";

/**
 * The notices of the third-party code the site sends a browser
 * (docs/decisions/0276), held over the build: the real `server.mts` answers
 * the file the build's last step wrote, that file holds the texts of what the
 * build bundled, and the source maps the step read are gone from everything
 * the server sends from disk.
 */

const HERE = dirname(fileURLToPath(import.meta.url));
const DOCS_ROOT = join(HERE, "..");
const PUBLISHED = [join(DOCS_ROOT, ".next", "static"), join(DOCS_ROOT, "public")];
const TARGET = `/${THIRD_PARTY_NOTICES_FILE}`;

// The docs app takes no workspace dependency, so the module that turns a
// build's files into the text is a copy of the web app's. The behaviour the
// copy therefore has is held by apps/web/third-party-notices-text.test.ts.
test("lib/third-party-notices-text.ts is byte-identical to the web module", () => {
  assert.equal(
    readFileSync(join(HERE, "../lib/third-party-notices-text.ts"), "utf8"),
    readFileSync(join(HERE, "../../web/third-party-notices-text.ts"), "utf8"),
  );
});

/** A file below the installed package `name`, as the directory `from` resolves it. */
const installed = (name: string, from: string, file: string) =>
  join(dirname(installedManifest(name, from)), file);

const NEXT = dirname(installedManifest("next", DOCS_ROOT));
const FUMADOCS_UI = installedManifest("fumadocs-ui", DOCS_ROOT);
const supplement = (file: string) => join(DOCS_ROOT, "third-party-notices", file);

/** What the text must hold byte for byte, by what each is. */
const HELD: Record<string, string> = {
  "React DOM's licence, from the copy Next bundles": join(NEXT, "dist/compiled/react-dom/LICENSE"),
  "Lucide's licence, from the copy fumadocs-ui bundles": installed(
    "fumadocs-ui",
    DOCS_ROOT,
    "dist/vendor/lucide-react/LICENSE",
  ),
  "the Apache text of @swc/helpers": installed("@swc/helpers", NEXT, "LICENSE"),
  "Tailwind's licence, for the stylesheet": installed("tailwindcss", DOCS_ROOT, "LICENSE"),
  "the supplement for fumadocs-ui": supplement("fumadocs-ui-MIT.txt"),
  "the supplement for react-remove-scroll-bar": supplement("react-remove-scroll-bar-MIT.txt"),
};

/** A text with each run of whitespace as one space. */
const collapsed = (text: string) => text.replace(/\s+/g, " ").trim();

/** The terms of the Apache License 2.0, from the kept text, between their two lines. */
function apacheTerms(): string {
  const lines = readFileSync(supplement("Apache-2.0.txt"), "utf8")
    .split("\n")
    .map((line) => line.trim());
  const from = lines.indexOf("TERMS AND CONDITIONS FOR USE, REPRODUCTION, AND DISTRIBUTION");
  const to = lines.indexOf("END OF TERMS AND CONDITIONS", from + 1);
  assert.ok(from !== -1 && to !== -1, "the kept Apache text lacks a line of its terms");
  return collapsed(lines.slice(from, to + 1).join("\n"));
}

/** The sections of a notices text: each package, the licence it declares and the texts under it. */
function sectionsOf(text: string) {
  const heading = /^={78}\n(.+) (\S+)\nDeclared licence: (.+)\n={78}\n/gm;
  const found = [...text.matchAll(heading)];
  return found.map((match, index) => ({
    name: match[1] as string,
    license: match[3] as string,
    body: text.slice(match.index + match[0].length, found[index + 1]?.index),
  }));
}

interface Answer {
  status: number;
  headers: Record<string, string | string[] | undefined>;
  body: Buffer;
}

let origin = "";
let output = "";
let stop: (() => Promise<void>) | undefined;
let answerWithin: AnswerWithin | undefined;

function ask(method: string, target: string): Promise<Answer> {
  return new Promise((resolve, reject) => {
    assert.notEqual(answerWithin, undefined, "no started server");
    const asked = (answerWithin as AnswerWithin)(
      request(`${origin}${target}`, { method }, (response) => {
        const chunks: Buffer[] = [];
        response.on("data", (chunk: Buffer) => chunks.push(chunk));
        response.once("error", reject);
        response.once("end", () =>
          resolve({
            status: response.statusCode ?? 0,
            headers: response.headers,
            body: Buffer.concat(chunks),
          }),
        );
      }),
      method,
      target,
    );
    asked.once("error", reject);
    asked.end();
  });
}

describe("the third-party notices, over the production server", () => {
  before(async () => {
    // No cookie, no credential: the reader is anyone who can reach the site.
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
      output += String(chunk);
    });
    owned.child.stderr?.on("data", (chunk: Buffer) => {
      output += String(chunk);
    });
    origin = await listeningOrigin(owned.child, () => output);
  });
  after(async () => {
    await stop?.();
  });

  test("GET answers the file the build wrote, as plain text, and it holds each text byte for byte", async () => {
    const written = readFileSync(join(DOCS_ROOT, "public", THIRD_PARTY_NOTICES_FILE));
    const answer = await ask("GET", TARGET);
    assert.equal(answer.status, 200, output);
    assert.match(String(answer.headers["content-type"]), /^text\/plain\b/);
    assert.equal(answer.body.equals(written), true, "the answer is not the file on disk");
    for (const [what, file] of Object.entries(HELD)) {
      assert.equal(answer.body.includes(readFileSync(file)), true, `the text lacks ${what}`);
    }
    // Its licence is the same bytes as fumadocs-ui's, so its section is asked for by its heading.
    const typography = JSON.parse(
      readFileSync(installed("@fumadocs/tailwind", dirname(FUMADOCS_UI), "package.json"), "utf8"),
    );
    assert.equal(
      answer.body.includes(`\n@fumadocs/tailwind ${typography.version}\n`),
      true,
      "the text lacks the section of @fumadocs/tailwind, whose plugin writes rules into the stylesheet",
    );
  });

  test("every section that declares the Apache License 2.0 holds its terms", async () => {
    const sections = sectionsOf((await ask("GET", TARGET)).body.toString("utf8"));
    // An empty or misread parse would pass the loop below.
    assert.ok(
      sections.some(({ name }) => name === "next"),
      "the text was not read into its sections: none is the section of next",
    );
    const declaring = sections.filter(({ license }) =>
      /(^|[^a-z0-9.-])apache-2\.0($|[^a-z0-9.-])/i.test(license),
    );
    assert.ok(
      declaring.some(({ name }) => name === "@swc/helpers"),
      "no section of @swc/helpers, which declares the licence, was read",
    );
    const terms = apacheTerms();
    assert.deepEqual(
      declaring.filter(({ body }) => !collapsed(body).includes(terms)).map(({ name }) => name),
      [],
    );
  });
});

describe("the source maps the build read its modules from", () => {
  const files = PUBLISHED.flatMap((directory) =>
    (readdirSync(directory, { recursive: true }) as string[])
      .map((name) => join(directory, name))
      .filter((file) => statSync(file).isFile()),
  );

  test("the walk is over the scripts and the stylesheet the site sends", () => {
    for (const extension of [".js", ".css"]) {
      assert.ok(
        files.some((file) => file.includes(join(".next", "static")) && file.endsWith(extension)),
        `no ${extension} file under .next/static`,
      );
    }
  });

  test("none is left under .next/static or public, and no file there names one", () => {
    assert.deepEqual(
      files.filter((file) => file.endsWith(".map")),
      [],
    );
    assert.deepEqual(
      files.filter((file) => readFileSync(file, "latin1").includes("sourceMappingURL")),
      [],
    );
  });
});

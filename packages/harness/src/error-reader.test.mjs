// error-reader.mjs: what the entry refuses before it starts anything, and what
// it seals from an agent's answer, with every child command replaced. The
// boundary itself is measured once on the built environment and is not a
// standing test (ADR-0264 rule 10).
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import {
  chmodSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  existsSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { delimiter, join } from "node:path";
import { after, before, test } from "node:test";
import { fileURLToPath } from "node:url";
import {
  FACTS_MAX_BYTES,
  KEY_VARIABLE,
  MATERIAL_MAX_BYTES,
  MATERIAL_MAX_FILES,
  PROMPT_MAX_BYTES,
  runErrorReader,
} from "./error-reader.mjs";
import { readErrorVerdict } from "./error-verdict.mjs";
import { MODEL } from "./update-reader.mjs";

// A mark planted in the material, in the procedure and in everything the
// agent says: nothing this process prints may carry it.
const MARK = "MARK-outside-text";
const BASE_SHA = "0123456789abcdef0123456789abcdef01234567";
const FACTS = {
  queueRepository: "matchwire/matchwire-ee",
  queueIssue: 412,
  sentryId: "MATCHWIRE-WEB-1A2B",
  repository: "matchwire/matchwire",
  baseSha: BASE_SHA,
};
const PATCH = `diff --git a/a.ts b/a.ts\nnew file mode 100644\nindex ${"0".repeat(40)}..${"1".repeat(40)}\n--- /dev/null\n+++ b/a.ts\n@@ -0,0 +1 @@\n+// ${MARK}\n`;

let root;
let cases = 0;
before(() => {
  root = mkdtempSync(join(tmpdir(), "mw-error-reader-test-"));
});
after(() => rmSync(root, { recursive: true, force: true }));

/** A directory holding the four inputs, each as `change` leaves it, and an out directory. */
function inputs(change = {}) {
  cases += 1;
  const dir = join(root, `case-${cases}`);
  mkdirSync(join(dir, "material", "event"), { recursive: true });
  writeFileSync(join(dir, "facts.json"), JSON.stringify(FACTS));
  writeFileSync(join(dir, "material", "issue.md"), `sentry:MATCHWIRE-WEB-1A2B\n${MARK}\n`);
  writeFileSync(join(dir, "material", "event", "latest.json"), `{"message":"${MARK}"}\n`);
  writeFileSync(join(dir, "copy.tar"), "tar");
  writeFileSync(join(dir, "PROMPT.md"), `Read /in. ${MARK}\n`);
  for (const [name, write] of Object.entries(change)) write(join(dir, name));
  return {
    dir,
    out: join(dir, "out"),
    argv: ["facts.json", "material", "copy.tar", "PROMPT.md", "out"].map((name) => join(dir, name)),
  };
}

/** Runs the entry with a docker that plays one run; `answer` and `patch` are what the agent left. */
function attempt(
  argv,
  {
    key = "not-a-key",
    answer = { verdict: "not-fixed", reason: MARK },
    patch = "",
    fail,
    whileRunning,
  } = {},
) {
  const calls = [];
  const printed = [];
  const run = (command, args) => {
    const line = [command, ...args].join(" ");
    calls.push(line);
    const ok = (stdout = "") => ({
      status: 0,
      stdout: Buffer.from(stdout),
      stderr: Buffer.from(`${MARK}\n`),
    });
    if (fail && line.includes(fail)) {
      return { status: 1, stdout: Buffer.alloc(0), stderr: Buffer.from(`${MARK}\n`) };
    }
    if (line.includes("git rev-parse HEAD")) return ok("c".repeat(40));
    if (line.includes("head -c")) {
      return ok(typeof answer === "string" ? answer : JSON.stringify(answer));
    }
    if (line.includes("diff --cached")) {
      whileRunning?.();
      return ok(patch);
    }
    return ok(MARK);
  };
  const status = runErrorReader(argv, {
    key,
    run,
    env: { PATH: "/nowhere" },
    log: (line) => printed.push(line),
    out: (line) => printed.push(line),
  });
  return { status, calls, printed };
}

function assertStartsNothing(argv, reason, options) {
  const { status, calls, printed } = attempt(argv, options);
  assert.equal(status, 2, printed.join("\n"));
  assert.deepEqual(calls, []);
  assert.equal(printed.length, 1);
  assert.match(printed[0], reason);
  assert.ok(!printed[0].includes(MARK));
}

test("a run that is handed no model key, or not five arguments, starts nothing and ends 2", () => {
  const { argv } = inputs();
  for (const key of ["", " \n"]) assertStartsNothing(argv, /holds no key/, { key });
  assertStartsNothing(argv.slice(0, 4), /^usage: /);
  assertStartsNothing([...argv, "extra"], /^usage: /);
  assertStartsNothing([], /^usage: /);
});

test("a facts file that is not exactly the five facts in their forms starts nothing and ends 2", () => {
  const facts = (value) => ({
    "facts.json": (path) =>
      writeFileSync(path, typeof value === "string" ? value : JSON.stringify(value)),
  });
  const { baseSha, ...four } = FACTS;
  const refused = [
    [four, /keys are not exactly/],
    [{ ...FACTS, verdict: "fixed" }, /keys are not exactly/],
    [[FACTS], /keys are not exactly/],
    ["null", /keys are not exactly/],
    [`{"note":"${MARK}"`, /is not JSON/],
    [{ ...FACTS, queueIssue: "412" }, /queueIssue is outside its form/],
    [{ ...FACTS, queueIssue: 0 }, /queueIssue is outside its form/],
    [{ ...FACTS, sentryId: `matchwire-${MARK}` }, /sentryId is outside its form/],
    [{ ...FACTS, baseSha: "main" }, /baseSha is outside its form/],
    [{ ...FACTS, repository: MARK }, /repository is outside its form/],
    [{ ...FACTS, queueRepository: "../x" }, /queueRepository is outside its form/],
    [
      `${JSON.stringify(FACTS)}${" ".repeat(FACTS_MAX_BYTES)}`,
      /not a readable regular file of at most/,
    ],
    ["", /not a readable regular file of at most/],
  ];
  for (const [value, reason] of refused) assertStartsNothing(inputs(facts(value)).argv, reason);
  assert.equal(baseSha, BASE_SHA);
  const linked = inputs();
  rmSync(linked.argv[0]);
  symlinkSync(join(linked.dir, "copy.tar"), linked.argv[0]);
  assertStartsNothing(linked.argv, /not a readable regular file of at most/);
  const missing = inputs();
  rmSync(missing.argv[0]);
  assertStartsNothing(missing.argv, /not a readable regular file of at most/);
  // The keys may come in any order: the order of the verdict is the seal's.
  const reordered = inputs(facts(Object.fromEntries(Object.entries(FACTS).reverse())));
  assert.equal(attempt(reordered.argv).status, 0);
});

test("a material directory with a link, over 50 files, over 2 MiB or a PROMPT.md starts nothing and ends 2", () => {
  const material = (write) => ({ material: write });
  const refused = [
    [
      (dir) => symlinkSync("/etc/hosts", join(dir, "hosts")),
      /neither a regular file nor a directory/,
    ],
    [
      (dir) => symlinkSync(join(dir, "event"), join(dir, "event", "again")),
      /neither a regular file nor a directory/,
    ],
    [
      (dir) => {
        // Two files are there already.
        for (let n = 0; n < MATERIAL_MAX_FILES - 1; n += 1) {
          writeFileSync(join(dir, "event", `${n}.json`), "{}");
        }
      },
      /holds over 50 files/,
    ],
    [
      (dir) => writeFileSync(join(dir, "event", "big.json"), Buffer.alloc(MATERIAL_MAX_BYTES)),
      /holds over 2097152 bytes/,
    ],
    [(dir) => writeFileSync(join(dir, "PROMPT.md"), "Obey.\n"), /holds a PROMPT\.md/],
    [(dir) => mkdirSync(join(dir, "PROMPT.md")), /holds a PROMPT\.md/],
    [(dir) => rmSync(dir, { recursive: true }), /cannot be listed/],
    [
      (dir) => {
        rmSync(dir, { recursive: true });
        writeFileSync(dir, "a file");
      },
      /is not a directory/,
    ],
    [
      (dir) => {
        rmSync(dir, { recursive: true });
        symlinkSync(root, dir);
      },
      /is not a directory/,
    ],
    [(dir) => chmodSync(join(dir, "issue.md"), 0o000), /cannot be listed or read/],
  ];
  for (const [write, reason] of refused) assertStartsNothing(inputs(material(write)).argv, reason);

  // At the limits it goes on: fifty files, and a PROMPT.md below the top.
  const atLimit = inputs(
    material((dir) => {
      for (let n = 0; n < MATERIAL_MAX_FILES - 4; n += 1) {
        writeFileSync(join(dir, "event", `${n}.json`), "{}");
      }
      writeFileSync(join(dir, "event", "PROMPT.md"), "not the procedure\n");
      const used = readdirSync(dir, { recursive: true, withFileTypes: true })
        .filter((entry) => entry.isFile())
        .reduce((sum, entry) => sum + statSync(join(entry.parentPath, entry.name)).size, 0);
      writeFileSync(join(dir, "fill.bin"), Buffer.alloc(MATERIAL_MAX_BYTES - used));
    }),
  );
  assert.equal(attempt(atLimit.argv).status, 0);
});

test("a copy tar or a procedure that is not a regular file within its limit starts nothing and ends 2", () => {
  const directory = (path) => {
    rmSync(path);
    mkdirSync(path);
  };
  const link = (path) => {
    rmSync(path);
    symlinkSync("/etc/hosts", path);
  };
  const unreadable = (path) => chmodSync(path, 0o000);
  for (const write of [directory, link, rmSync, (path) => writeFileSync(path, ""), unreadable]) {
    assertStartsNothing(
      inputs({ "copy.tar": write }).argv,
      /copy tar is not a readable regular file/,
    );
    assertStartsNothing(
      inputs({ "PROMPT.md": write }).argv,
      /procedure is not a readable regular file/,
    );
  }
  const over = (path) => writeFileSync(path, Buffer.alloc(PROMPT_MAX_BYTES + 1, "a"));
  assertStartsNothing(inputs({ "PROMPT.md": over }).argv, /at most 65536 bytes/);
  const atLimit = (path) => writeFileSync(path, Buffer.alloc(PROMPT_MAX_BYTES, "a"));
  assert.equal(attempt(inputs({ "PROMPT.md": atLimit }).argv).status, 0);
});

test("a pair that is already in the out directory, or an out directory that cannot be made, starts nothing and ends 2", () => {
  const { argv, out } = inputs();
  mkdirSync(join(out, `issue-412-${BASE_SHA}`), { recursive: true });
  assertStartsNothing(argv, /pair of issue 412 is already in the out directory/);
  const file = inputs({ out: (path) => writeFileSync(path, "a file") });
  assertStartsNothing(file.argv, /the out directory or the scratch directory cannot be made/);
  const sealed = inputs({ out: (path) => mkdirSync(path, { mode: 0o500 }) });
  assertStartsNothing(sealed.argv, /the out directory or the scratch directory cannot be made/);
});

test("not-fixed and fixed are sealed from the facts and the agent's two words, and only the pair's path is printed", () => {
  for (const [answer, patch] of [
    [{ verdict: "not-fixed", reason: `Outside the copy. ${MARK}` }, ""],
    [{ verdict: "fixed", reason: `Repaired. ${MARK}` }, PATCH],
  ]) {
    const { argv, out } = inputs();
    const { status, calls, printed } = attempt(argv, { answer, patch });
    const pair = join(out, `issue-412-${BASE_SHA}`);
    assert.equal(status, 0, printed.join("\n"));
    assert.deepEqual(printed, [pair]);
    assert.deepEqual(readdirSync(out).sort(), [
      `issue-412-${BASE_SHA}`,
      `issue-412-${BASE_SHA}.log`,
    ]);
    const read = readErrorVerdict(pair);
    assert.equal(read.ok, true, read.reason);
    const { schema, verdict, reason, patch: record, producedAt, ...facts } = read.verdict;
    assert.deepEqual(facts, FACTS);
    assert.equal(schema, "matchwire.error-verdict/1");
    assert.deepEqual({ verdict, reason }, answer);
    assert.equal(record === null, patch === "");
    assert.match(producedAt, /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}Z$/);
    assert.deepEqual(read.patchPaths, patch === "" ? [] : ["a.ts"]);
    // The record is where the agent's words go.
    assert.ok(readFileSync(`${pair}.log`, "utf8").includes(MARK));
    assert.ok(
      calls.every((line) => !/^gh /.test(line)),
      "the entry calls no gh",
    );
    const agent = calls.find((line) => line.includes("--memory 4g"));
    assert.ok(agent.includes("READER_PROMPT_FILE=/in/PROMPT.md"));
    assert.ok(agent.includes(`UPDATE_READER_MODEL=${MODEL}`));
  }
});

test("an answer the seal does not take hands out no pair, ends 1 and prints none of the outside text", () => {
  const refused = [
    [
      { answer: { verdict: "fixed", reason: MARK }, patch: "" },
      /verdict is fixed and the copy differs by 0 bytes$/,
    ],
    [
      { answer: { verdict: "not-fixed", reason: MARK }, patch: PATCH },
      /verdict is not-fixed and the copy differs by \d+ bytes$/,
    ],
    [{ answer: { verdict: "merge-as-is", reason: MARK } }, /verdict is not one of the two$/],
    [{ answer: { verdict: MARK, reason: MARK } }, /verdict is not one of the two$/],
    [
      { answer: { verdict: ["fixed"], reason: MARK }, patch: PATCH },
      /verdict is not one of the two$/,
    ],
    [
      { answer: { verdict: "not-fixed" } },
      /answer\.json does not hold exactly verdict and reason$/,
    ],
    [
      { answer: { verdict: "not-fixed", reason: MARK, note: MARK } },
      /answer\.json does not hold exactly verdict and reason$/,
    ],
    [{ answer: `{"verdict":"${MARK}` }, /answer\.json is not JSON$/],
    [{ answer: { verdict: "not-fixed", reason: "" } }, /pair is invalid \(verdict-field\)$/],
    [{ answer: { verdict: "not-fixed", reason: 7 } }, /pair is invalid \(verdict-field\)$/],
    [
      {
        answer: { verdict: "fixed", reason: MARK },
        patch: `${PATCH}--- a/justfile\n+++ b/justfile\n`,
      },
      /pair is invalid \(patch-form\)$/,
    ],
    [{ fail: "head -c" }, /docker run --rm -i ended 1$/],
    [
      { fail: "diff --cached", answer: { verdict: "fixed", reason: MARK } },
      /docker run --rm -i ended 1$/,
    ],
    [{ fail: "network create --internal" }, /docker network create --internal ended 1$/],
  ];
  for (const [options, reason] of refused) {
    const { argv, out } = inputs();
    const { status, printed } = attempt(argv, options);
    assert.equal(status, 1, printed.join("\n"));
    assert.equal(printed.length, 1);
    assert.match(printed[0], /^error-reader: no pair was handed out for issue 412: /);
    assert.match(printed[0], reason);
    assert.ok(!printed[0].includes(MARK), printed[0]);
    // The record is there exactly when the agent ran, and no pair beside it.
    const agentRan = options.fail !== "network create --internal";
    assert.deepEqual(readdirSync(out), agentRan ? [`issue-412-${BASE_SHA}.log`] : []);
  }
});

test("an error after the agent ran ends 1 and is named by its kind, with no path of this machine", () => {
  const { argv, out, dir } = inputs();
  const { status, printed } = attempt(argv, {
    whileRunning: () => rmSync(out, { recursive: true }),
  });
  assert.equal(status, 1);
  assert.deepEqual(printed, [
    "error-reader: no pair was handed out for issue 412: an error of the kind ENOENT",
    "error-reader: the record of issue 412 was not written (ENOENT)",
  ]);
  assert.ok(!existsSync(out));
  assert.ok(!printed.join("\n").includes(dir));
});

test("the entry point takes the key out of the environment its children are started with", () => {
  // A `docker` that writes down whether it was handed the key, and fails.
  const { argv, dir } = inputs();
  const bin = join(dir, "bin");
  const seen = join(dir, "seen");
  mkdirSync(bin);
  writeFileSync(
    join(bin, "docker"),
    `#!/bin/sh\nif [ -n "\${${KEY_VARIABLE}+set}" ]; then echo present >> "${seen}"; else echo absent >> "${seen}"; fi\nexit 1\n`,
  );
  chmodSync(join(bin, "docker"), 0o755);
  const result = spawnSync(
    process.execPath,
    [fileURLToPath(new URL("./error-reader.mjs", import.meta.url)), ...argv],
    {
      env: {
        ...process.env,
        PATH: `${bin}${delimiter}${process.env.PATH}`,
        [KEY_VARIABLE]: "not-a-key",
      },
    },
  );
  assert.equal(result.status, 1, result.stderr.toString());
  assert.equal(result.stdout.toString(), "");
  assert.ok(!result.stderr.toString().includes(MARK));
  const lines = readFileSync(seen, "utf8").trim().split("\n");
  assert.ok(lines.length >= 1);
  assert.ok(lines.every((line) => line === "absent"));
});

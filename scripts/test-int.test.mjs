import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import {
  findDotenv,
  laneEnv,
  main,
  redact,
  resolveTarget,
  selectLanes,
  withheldLine,
} from "./test-int.mjs";

const DEV_DB = "postgresql://matchwire:matchwire@localhost:5432/matchwire";

test("the target is db-test on 5433 unless MW_TEST_DATABASE_URL names one, and DATABASE_URL never selects it", () => {
  assert.deepEqual(resolveTarget({ DATABASE_URL: DEV_DB }), {
    url: "postgresql://matchwire:matchwire@127.0.0.1:5433/matchwire",
    source: "compose db-test on MW_TEST_DB_PORT, default 5433",
    managed: true,
  });
  const moved = resolveTarget({ DATABASE_URL: DEV_DB, MW_TEST_DB_PORT: "55433" });
  assert.equal(moved.url, "postgresql://matchwire:matchwire@127.0.0.1:55433/matchwire");
  assert.equal(moved.managed, true);
  assert.deepEqual(resolveTarget({ DATABASE_URL: DEV_DB, MW_TEST_DATABASE_URL: DEV_DB }), {
    url: DEV_DB,
    source: "MW_TEST_DATABASE_URL",
    managed: false,
  });
  assert.equal(resolveTarget({ MW_TEST_DATABASE_URL: "" }).managed, true);
});

test("no lane named runs all six in order; named lanes run in that order; an unknown name is refused", () => {
  const names = (words) => selectLanes(words).map((lane) => lane.name);
  assert.deepEqual(names([]), ["db", "rag", "jobs", "mcp", "backend", "web"]);
  assert.deepEqual(names([""]), ["db", "rag", "jobs", "mcp", "backend", "web"]);
  assert.deepEqual(names(["web db"]), ["db", "web"]);
  assert.deepEqual(names(["@matchwire/rag"]), ["rag"]);
  assert.throws(() => selectLanes(["rag dbb"]), /unknown lane dbb/);
});

test("the printed target hides the password", () => {
  assert.equal(
    redact("postgresql://matchwire:s3cret@db.example:5432/matchwire"),
    "postgresql://matchwire:***@db.example:5432/matchwire",
  );
});

const TARGET = "postgresql://matchwire:matchwire@127.0.0.1:5433/matchwire";

test("a name written in .env stays out of the lanes wherever its value came from; the rest pass; DATABASE_URL is the target", () => {
  const dotenv = [
    "# a comment line: COMMENTED=not-a-name",
    "#COMMENTED_OUT=value-commented",
    "DATABASE_URL=postgresql://matchwire:matchwire@localhost:5432/matchwire",
    'S3_ENDPOINT="http://127.0.0.1:9"',
    "S3_REGION='value-single-quoted'",
    "S3_BUCKET=#value-hash",
    "MW_ATTRIBUTION=",
    "export MW_PUBLIC_WEB_URL=https://value-exported.invalid",
    "",
  ].join("\n");
  const env = {
    PATH: "/usr/bin",
    MW_ACTOR_EMAIL: "from-the-shell",
    DATABASE_URL: "postgresql://matchwire:matchwire@localhost:5432/matchwire",
    S3_ENDPOINT: "http://127.0.0.1:9",
    S3_REGION: "value-single-quoted",
    S3_BUCKET: "",
    MW_ATTRIBUTION: "",
    // The shell set it too; `just` keeps the shell's value, and it is withheld all the same.
    MW_PUBLIC_WEB_URL: "https://value-from-the-shell.invalid",
  };
  const result = laneEnv(env, dotenv, TARGET);
  assert.deepEqual(result.env, {
    PATH: "/usr/bin",
    MW_ACTOR_EMAIL: "from-the-shell",
    DATABASE_URL: TARGET,
  });
  assert.deepEqual(result.withheld, [
    "MW_ATTRIBUTION",
    "MW_PUBLIC_WEB_URL",
    "S3_BUCKET",
    "S3_ENDPOINT",
    "S3_REGION",
  ]);
  const line = withheldLine(result.withheld);
  assert.equal(
    line,
    "test-int: 5 names set in .env are not passed to the lanes: MW_ATTRIBUTION, MW_PUBLIC_WEB_URL, S3_BUCKET, S3_ENDPOINT, S3_REGION\n",
  );
  for (const value of [
    "127.0.0.1:9",
    "value-single-quoted",
    "value-hash",
    "value-exported",
    "value-from-the-shell",
    "localhost:5432",
  ]) {
    assert.ok(!line.includes(value), `the line carries the value ${value}`);
  }
  assert.equal(
    withheldLine(["S3_REGION"]),
    "test-int: 1 name set in .env is not passed to the lanes: S3_REGION\n",
  );
});

test("with no .env the environment passes as it is, DATABASE_URL replaced, and nothing is withheld", () => {
  const env = { PATH: "/usr/bin", S3_REGION: "from-the-shell", DATABASE_URL: DEV_DB };
  const result = laneEnv(env, null, TARGET);
  assert.deepEqual(result.env, {
    PATH: "/usr/bin",
    S3_REGION: "from-the-shell",
    DATABASE_URL: TARGET,
  });
  assert.deepEqual(result.withheld, []);
  assert.equal(withheldLine(result.withheld), "");
});

test("the .env is the first one walking up from the checkout root, as `just` finds it", (t) => {
  const outer = mkdtempSync(join(tmpdir(), "test-int-dotenv-"));
  t.after(() => rmSync(outer, { recursive: true, force: true }));
  const root = join(outer, "middle", "checkout");
  mkdirSync(root, { recursive: true });
  assert.equal(
    findDotenv("/a/b", () => false),
    null,
  );
  writeFileSync(join(outer, ".env"), "S3_REGION=x\n");
  assert.equal(findDotenv(root), join(outer, ".env"));
  writeFileSync(join(outer, "middle", ".env"), "S3_BUCKET=x\n");
  assert.equal(findDotenv(root), join(outer, "middle", ".env"));
  writeFileSync(join(root, ".env"), "S3_ENDPOINT=x\n");
  assert.equal(findDotenv(root), join(root, ".env"));
});

test("a .env that is there but cannot be read stops the run with exit 1 before anything starts", () => {
  const started = [];
  const errors = [];
  const status = main([], {
    root: "/checkout",
    env: { PATH: "/usr/bin" },
    findDotenv: () => "/checkout/.env",
    readFile: () => {
      throw Object.assign(new Error("EACCES: permission denied, open '/checkout/.env'"), {
        code: "EACCES",
      });
    },
    run: (file, args) => {
      started.push([file, ...args].join(" "));
      return 0;
    },
    stdout: () => {},
    stderr: (text) => errors.push(text),
  });
  assert.equal(status, 1);
  assert.deepEqual(started, []);
  assert.match(errors.join(""), /\/checkout\/\.env/);
});

test("the lanes are spawned with the withheld environment, and only them", () => {
  const spawned = [];
  const out = [];
  const status = main(["db"], {
    root: "/checkout",
    env: { PATH: "/usr/bin", S3_REGION: "x", MW_TEST_DATABASE_URL: TARGET },
    findDotenv: () => "/checkout/.env",
    readFile: () => "S3_REGION=x\n",
    run: (file, args, env) => {
      spawned.push({ command: [file, ...args].join(" "), env });
      return 0;
    },
    checkPreconditions: () => [],
    stdout: (text) => out.push(text),
    stderr: () => {},
  });
  assert.equal(status, 0);
  const lane = spawned.find((s) => s.command.includes("test:int"));
  assert.equal(lane.env.S3_REGION, undefined);
  assert.equal(lane.env.DATABASE_URL, TARGET);
  const build = spawned.find((s) => s.command.includes("turbo"));
  assert.equal(build.env.S3_REGION, "x");
  assert.match(out.join(""), /1 name set in \.env is not passed to the lanes: S3_REGION/);
});

/** `main` over lanes with the machine replaced: the commands it started, what it printed, its status. */
function runMain(lanes, { violations = {}, statusOf = () => 0 } = {}) {
  const started = [];
  const out = [];
  const asked = [];
  const status = main(lanes, {
    root: "/checkout",
    env: { PATH: "/usr/bin", MW_TEST_DATABASE_URL: TARGET },
    findDotenv: () => null,
    run: (file, args) => {
      const command = [file, ...args].join(" ");
      started.push(command);
      return statusOf(command);
    },
    checkPreconditions: (root, name) => {
      asked.push(`${root} ${name}`);
      return violations[name] ?? [];
    },
    stdout: (text) => out.push(text),
    stderr: () => {},
  });
  return { status, started, asked, out: out.join("") };
}

const BUILD = "pnpm turbo run build --filter=@matchwire/mcp^... --filter=@matchwire/web";
const stale = (name) => ({ package: name, reason: "stale", src: 2e12, dist: 1e12 });

test("a dist the build left older than src is rebuilt without the cache, once, before any lane", () => {
  const result = runMain(["mcp web"], {
    violations: {
      "@matchwire/mcp": [stale("@matchwire/db")],
      "@matchwire/web": [
        stale("@matchwire/db"),
        stale("@matchwire/agents"),
        { package: "@matchwire/schema", reason: "missing", src: 2e12, dist: null },
      ],
    },
  });
  assert.equal(result.status, 0);
  assert.deepEqual(result.asked, ["/checkout @matchwire/mcp", "/checkout @matchwire/web"]);
  assert.deepEqual(result.started, [
    BUILD,
    "pnpm turbo run build --force --only --filter=@matchwire/agents --filter=@matchwire/db",
    "pnpm --filter @matchwire/mcp test:int",
    "pnpm --filter @matchwire/web test:int",
  ]);
  assert.match(
    result.out,
    /test-int: turbo answered from its cache and left dist older than src for @matchwire\/agents, @matchwire\/db — rebuilding without the cache\n/,
  );
});

test("with no stale dist after the build nothing is rebuilt, a missing dist included", () => {
  const result = runMain(["mcp web"], {
    violations: {
      "@matchwire/web": [
        { package: "@matchwire/schema", reason: "missing", src: 2e12, dist: null },
      ],
    },
  });
  assert.equal(result.status, 0);
  assert.deepEqual(result.started, [
    BUILD,
    "pnpm --filter @matchwire/mcp test:int",
    "pnpm --filter @matchwire/web test:int",
  ]);
  assert.doesNotMatch(result.out, /rebuilding/);
});

test("a rebuild that fails returns its status and starts no lane", () => {
  const result = runMain(["mcp web"], {
    violations: { "@matchwire/mcp": [stale("@matchwire/db")] },
    statusOf: (command) => (command.includes("--force") ? 7 : 0),
  });
  assert.equal(result.status, 7);
  assert.deepEqual(result.started, [
    BUILD,
    "pnpm turbo run build --force --only --filter=@matchwire/db",
  ]);
});

test("a build that fails asks nothing of the gate and rebuilds nothing", () => {
  const result = runMain(["mcp"], { statusOf: () => 3 });
  assert.equal(result.status, 3);
  assert.deepEqual(result.asked, []);
  assert.deepEqual(result.started, ["pnpm turbo run build --filter=@matchwire/mcp^..."]);
});

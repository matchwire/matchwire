import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { after, test } from "node:test";
import { fileURLToPath } from "node:url";
import { intendedPort, parsePsOutput, runningDb } from "./check-db-port.mjs";

const SCRIPTS_DIR = dirname(fileURLToPath(import.meta.url));
const SCRIPT = join(SCRIPTS_DIR, "check-db-port.mjs");

// `docker compose --profile infra config --format json`, trimmed (the rest of
// the file is irrelevant to the gate).
function configJson(published, testPublished = 5433) {
  return {
    name: "matchwire",
    services: {
      db: {
        image: "paradedb/paradedb:0.24.1-pg16",
        ports: [{ mode: "ingress", target: 5432, published: String(published), protocol: "tcp" }],
      },
      "db-test": {
        image: "paradedb/paradedb:0.24.1-pg16",
        ports: [
          {
            mode: "ingress",
            host_ip: "127.0.0.1",
            target: 5432,
            published: String(testPublished),
            protocol: "tcp",
          },
        ],
      },
      redis: { ports: [{ mode: "ingress", target: 6379, published: "6379", protocol: "tcp" }] },
    },
  };
}

// One row of `docker compose ps --all --format json db` as printed on this
// machine: two Publishers (IPv4 and IPv6) for the same mapping. `publishers`
// replaces the list for a container that publishes no host port.
function psRow({
  state = "running",
  published = 5432,
  service = "db",
  name = "matchwire-db-1",
  publishers,
} = {}) {
  return {
    ID: "05b0735b1853",
    Name: name,
    Service: service,
    Project: "matchwire",
    State: state,
    Status: state === "running" ? "Up 8 days (healthy)" : "Created",
    Publishers:
      publishers ??
      (state === "created"
        ? []
        : [
            { URL: "0.0.0.0", TargetPort: 5432, PublishedPort: published, Protocol: "tcp" },
            { URL: "::", TargetPort: 5432, PublishedPort: published, Protocol: "tcp" },
          ]),
  };
}

test("intendedPort reads the published host port mapped onto the db container's 5432", () => {
  assert.equal(intendedPort(configJson(5432)), 5432);
  assert.equal(intendedPort(configJson(55432)), 55432);
  assert.equal(intendedPort({ services: { redis: configJson(1).services.redis } }), null);
  assert.equal(intendedPort({}), null);
});

test("runningDb returns the running db row's name and host port for 5432, and null for everything else", () => {
  assert.deepEqual(runningDb([psRow()]), { name: "matchwire-db-1", published: 5432 });
  assert.deepEqual(runningDb([psRow({ published: 55432 })]), {
    name: "matchwire-db-1",
    published: 55432,
  });
  assert.equal(runningDb([psRow({ state: "exited" })]), null);
  assert.equal(runningDb([psRow({ state: "created" })]), null);
  assert.equal(runningDb([psRow({ service: "redis", name: "matchwire-redis-1" })]), null);
  assert.equal(runningDb([]), null);
  // A second running db row (`compose run db …`) that publishes nothing never
  // hides the port the shared container publishes.
  assert.deepEqual(runningDb([psRow({ name: "matchwire-db-run-ab12", publishers: [] }), psRow()]), {
    name: "matchwire-db-1",
    published: 5432,
  });
});

test("parsePsOutput accepts one object per line, a JSON array, and empty output", () => {
  const row = psRow();
  assert.deepEqual(parsePsOutput(`${JSON.stringify(row)}\n`), [row]);
  assert.equal(
    parsePsOutput(`${JSON.stringify(row)}\n${JSON.stringify(psRow({ state: "exited" }))}\n`).length,
    2,
  );
  assert.deepEqual(parsePsOutput(JSON.stringify([row])), [row]);
  assert.deepEqual(parsePsOutput("\n"), []);
  assert.throws(() => parsePsOutput("not json"));
});

// Fake compose: serves the canned output for `config` / `ps` from the fixture
// dir, exits with the canned code, and records every invocation. Paths come
// from mkdtemp (no whitespace), matching the seam's whitespace-split contract.
const FIXTURES = mkdtempSync(join(tmpdir(), "check-db-port-"));
const FAKE = join(FIXTURES, "fake-compose.mjs");
after(() => rmSync(FIXTURES, { recursive: true, force: true }));
writeFileSync(
  FAKE,
  `import { appendFileSync, readFileSync } from "node:fs";
import { join } from "node:path";
const [dir, ...args] = process.argv.slice(2);
appendFileSync(join(dir, "calls.log"), args.join(" ") + "\\n");
const sub = args.includes("config") ? "config" : "ps";
process.stdout.write(readFileSync(join(dir, sub + ".out"), "utf8"));
process.exitCode = Number(readFileSync(join(dir, sub + ".exit"), "utf8"));
`,
);

function makeFixture(t, { config = configJson(5432), ps = [psRow()], exits = {} } = {}) {
  const dir = mkdtempSync(join(FIXTURES, "case-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  writeFileSync(
    join(dir, "config.out"),
    typeof config === "string" ? config : JSON.stringify(config),
  );
  writeFileSync(
    join(dir, "ps.out"),
    typeof ps === "string"
      ? ps
      : ps.map((row) => JSON.stringify(row)).join("\n") + (ps.length ? "\n" : ""),
  );
  writeFileSync(join(dir, "config.exit"), String(exits.config ?? 0));
  writeFileSync(join(dir, "ps.exit"), String(exits.ps ?? 0));
  return dir;
}

function runGate(dir, extraEnv = {}, services = []) {
  const env = {
    ...process.env,
    MW_DB_PORT_CHECK_COMPOSE_CMD: `${process.execPath} ${FAKE} ${dir}`,
  };
  delete env.MW_SKIP_DB_PORT_CHECK;
  Object.assign(env, extraEnv);
  return spawnSync(process.execPath, [SCRIPT, ...services], { encoding: "utf8", env });
}

function calls(dir) {
  const log = join(dir, "calls.log");
  return existsSync(log) ? readFileSync(log, "utf8").split("\n").filter(Boolean) : [];
}

test("AC-2 mismatch: running on 5432 while this checkout resolves 55432 → exit 1 naming the container, both ports and the fix", (t) => {
  const dir = makeFixture(t, { config: configJson(55432), ps: [psRow({ published: 5432 })] });
  const result = runGate(dir);
  assert.equal(result.status, 1, result.stderr);
  for (const word of [
    "matchwire-db-1",
    "5432",
    "55432",
    "MW_DB_PORT",
    "DATABASE_URL",
    "MW_SKIP_DB_PORT_CHECK=1",
  ]) {
    assert.match(
      result.stderr,
      new RegExp(word.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")),
      `stderr must name ${word}`,
    );
  }
  // The canonical command name, and not the command of the seam: `runGate`
  // sets the seam to the fake compose command for this child.
  assert.match(result.stderr, /`docker compose up`/);
  assert.doesNotMatch(result.stderr, /fake-compose/);
  assert.equal(result.stdout, "");
  assert.deepEqual(calls(dir), [
    "--profile infra config --format json",
    "ps --all --format json db db-test",
  ]);
});

test("db-test is judged on MW_TEST_DB_PORT, and each recipe's gate judges only the services it names", (t) => {
  const testRow = psRow({
    service: "db-test",
    name: "matchwire-db-test-1",
    publishers: [{ URL: "127.0.0.1", TargetPort: 5432, PublishedPort: 5433, Protocol: "tcp" }],
  });
  const ps = [psRow({ published: 5432 }), testRow];

  const moved = runGate(makeFixture(t, { config: configJson(5432, 55433), ps }));
  assert.equal(moved.status, 1, moved.stderr);
  for (const word of [
    "matchwire-db-test-1",
    "5433",
    "55433",
    "MW_TEST_DB_PORT",
    "`just test-int`",
  ]) {
    assert.ok(moved.stderr.includes(word), `stderr must name ${word}`);
  }
  assert.doesNotMatch(moved.stderr, /matchwire-db-1/);

  // `just migrate` gates db alone: a moved db-test port does not refuse it.
  const dbOnlyDir = makeFixture(t, { config: configJson(5432, 55433), ps });
  const dbOnly = runGate(dbOnlyDir, {}, ["db"]);
  assert.equal(dbOnly.status, 0, dbOnly.stderr);
  assert.deepEqual(calls(dbOnlyDir).slice(1), ["ps --all --format json db"]);

  // `just test-int` gates db-test alone: the dev db running without a host
  // port does not refuse it, and an agreeing db-test passes in silence.
  const unpublishedDb = [psRow({ publishers: [] }), testRow];
  const testOnly = runGate(makeFixture(t, { config: configJson(5432), ps: unpublishedDb }), {}, [
    "db-test",
  ]);
  assert.equal(testOnly.status, 0, testOnly.stderr);
  assert.equal(testOnly.stderr, "");

  const unknown = runGate(makeFixture(t), {}, ["dbtest"]);
  assert.equal(unknown.status, 2);
  assert.match(unknown.stderr, /unknown service dbtest/);
});

// A running container that publishes no host port prints its exposed port as
// one Publisher with `PublishedPort: 0` (the shape compose prints on this
// machine for a service with no `ports`); an empty list is the other spelling.
const UNPUBLISHED = [[{ URL: "", TargetPort: 5432, PublishedPort: 0, Protocol: "tcp" }], []];

test("running without a host port while this checkout publishes one → exit 1 naming the container, the intended port and the fix; silence when the config publishes none either", (t) => {
  for (const publishers of UNPUBLISHED) {
    const dir = makeFixture(t, { config: configJson(55432), ps: [psRow({ publishers })] });
    const result = runGate(dir);
    assert.equal(result.status, 1, result.stderr);
    for (const word of [
      "matchwire-db-1 is running without a host port",
      "`docker ps --filter publish=55432`",
      "MW_DB_PORT",
      "MW_SKIP_DB_PORT_CHECK=1",
    ]) {
      assert.ok(result.stderr.includes(word), `stderr must name ${word}`);
    }
    assert.match(result.stderr, /`docker compose up`/);
    assert.doesNotMatch(result.stderr, /fake-compose/);
    assert.equal(result.stdout, "");

    const config = configJson(5432);
    delete config.services.db.ports;
    const agreed = runGate(makeFixture(t, { config, ps: [psRow({ publishers })] }));
    assert.equal(agreed.status, 0, agreed.stderr);
    assert.equal(agreed.stderr, "");
  }
});

test("AC-3 match: both 5432 → exit 0 and silence", (t) => {
  const dir = makeFixture(t, { config: configJson(5432), ps: [psRow({ published: 5432 })] });
  const result = runGate(dir);
  assert.equal(result.status, 0, result.stderr);
  assert.equal(result.stderr, "");
});

test("AC-4 absent: no db row, or only a `created` row, → exit 0 and silence even when the ports differ", (t) => {
  const empty = runGate(makeFixture(t, { config: configJson(55432), ps: [] }));
  assert.equal(empty.status, 0, empty.stderr);
  assert.equal(empty.stderr, "");
  const created = runGate(
    makeFixture(t, { config: configJson(55432), ps: [psRow({ state: "created" })] }),
  );
  assert.equal(created.status, 0, created.stderr);
  assert.equal(created.stderr, "");
  const exited = runGate(
    makeFixture(t, {
      config: configJson(55432),
      ps: [psRow({ state: "exited", published: 5432 })],
    }),
  );
  assert.equal(exited.status, 0, exited.stderr);
  assert.equal(exited.stderr, "");
});

test("AC-5 escape hatch: MW_SKIP_DB_PORT_CHECK=1 → exit 0 without calling compose at all", (t) => {
  const dir = makeFixture(t, { config: configJson(55432), ps: [psRow({ published: 5432 })] });
  const result = runGate(dir, { MW_SKIP_DB_PORT_CHECK: "1" });
  assert.equal(result.status, 0, result.stderr);
  assert.equal(result.stderr, "");
  assert.deepEqual(calls(dir), []);
});

test("AC-6 fail-open: compose exiting non-zero or printing non-JSON → exit 0 with one warning line", (t) => {
  const nonZero = runGate(makeFixture(t, { exits: { config: 1 } }));
  assert.equal(nonZero.status, 0, nonZero.stderr);
  assert.equal(nonZero.stderr.trim().split("\n").length, 1);
  assert.match(nonZero.stderr, /check-db-port: warning/);

  const psDown = runGate(makeFixture(t, { exits: { ps: 125 } }));
  assert.equal(psDown.status, 0, psDown.stderr);
  assert.equal(psDown.stderr.trim().split("\n").length, 1);
  assert.match(psDown.stderr, /docker compose ps/);

  const garbage = runGate(makeFixture(t, { ps: "Cannot connect to the Docker daemon\n" }));
  assert.equal(garbage.status, 0, garbage.stderr);
  assert.equal(garbage.stderr.trim().split("\n").length, 1);
  assert.match(garbage.stderr, /check-db-port: warning/);

  const unreachable = runGate(makeFixture(t), {
    MW_DB_PORT_CHECK_COMPOSE_CMD: join(FIXTURES, "no-such-compose-binary"),
  });
  assert.equal(unreachable.status, 0, unreachable.stderr);
  assert.equal(unreachable.stderr.trim().split("\n").length, 1);
});

import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import process from "node:process";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { main, resolveServices, variableOf } from "./smoke-services.mjs";

const SCRIPT = fileURLToPath(new URL("./smoke-services.mjs", import.meta.url));

// Fictional IDs: no deployment has them.
const IDS = {
  backend: "00000000-0000-4000-8000-00000000000a",
  worker: "00000000-0000-4000-8000-00000000000b",
  web: "00000000-0000-4000-8000-00000000000c",
  docs: "00000000-0000-4000-8000-00000000000d",
};
const NAMES = Object.keys(IDS);
const ENV = Object.fromEntries(NAMES.map((name) => [variableOf(name), IDS[name]]));

function run(argv, env) {
  const out = [];
  const err = [];
  const code = main({ argv, env, log: (line) => out.push(line), error: (line) => err.push(line) });
  return { code, out, err };
}

test("four names print their pairs on one line, in argument order", () => {
  assert.deepEqual(run(NAMES, ENV), {
    code: 0,
    out: [`backend=${IDS.backend} worker=${IDS.worker} web=${IDS.web} docs=${IDS.docs}`],
    err: [],
  });
  const reversed = run(["docs", "backend"], ENV);
  assert.deepEqual(reversed.out, [`docs=${IDS.docs} backend=${IDS.backend}`]);
});

test("a name reads PROD_SERVICE_ID_<NAME> and no other variable", () => {
  assert.equal(variableOf("web"), "PROD_SERVICE_ID_WEB");
  assert.deepEqual(resolveServices(["web2"], { PROD_SERVICE_ID_WEB2: IDS.web }), {
    line: `web2=${IDS.web}`,
  });
  const { code, err } = run(["web"], { WEB: IDS.web, PROD_SERVICE_ID_web: IDS.web });
  assert.equal(code, 2);
  assert.match(err[0], /PROD_SERVICE_ID_WEB is not set/);
});

// Each bad input, the one line it must produce, and a value that must not be in it.
const MARKER = "11111111-2222-4333-8444-555555555555";
const PROBLEMS = {
  "an unset secret": {
    env: { ...ENV, PROD_SERVICE_ID_WORKER: undefined },
    error: /^::error::smoke-services: PROD_SERVICE_ID_WORKER is not set /,
  },
  "an empty secret": {
    env: { ...ENV, PROD_SERVICE_ID_DOCS: "" },
    error: /^::error::smoke-services: PROD_SERVICE_ID_DOCS is not set /,
  },
  "a value that is not a UUID": {
    env: { ...ENV, PROD_SERVICE_ID_WEB: `${MARKER}-x` },
    error: /^::error::smoke-services: PROD_SERVICE_ID_WEB is not a lowercase UUID /,
  },
  "a UUID with a trailing line break": {
    env: { ...ENV, PROD_SERVICE_ID_WEB: `${MARKER}\n` },
    error: /^::error::smoke-services: PROD_SERVICE_ID_WEB is not a lowercase UUID /,
  },
  "a UUID after a space": {
    env: { ...ENV, PROD_SERVICE_ID_WEB: ` ${MARKER}` },
    error: /^::error::smoke-services: PROD_SERVICE_ID_WEB is not a lowercase UUID /,
  },
  "an uppercase UUID": {
    env: { ...ENV, PROD_SERVICE_ID_WEB: MARKER.replace("5555", "ABCD") },
    error: /^::error::smoke-services: PROD_SERVICE_ID_WEB is not a lowercase UUID /,
  },
  "two names with the same ID": {
    env: { ...ENV, PROD_SERVICE_ID_BACKEND: MARKER, PROD_SERVICE_ID_DOCS: MARKER },
    error:
      /^::error::smoke-services: PROD_SERVICE_ID_DOCS holds the same ID as PROD_SERVICE_ID_BACKEND /,
  },
  "a repeated name": {
    argv: [...NAMES, "web"],
    error: /^::error::smoke-services: the service name 'web' is given more than once /,
  },
  "a name that is not lowercase letters and digits": {
    argv: ["backend", MARKER],
    env: { ...ENV, [`PROD_SERVICE_ID_${MARKER.toUpperCase()}`]: IDS.web },
    error: /^::error::smoke-services: argument 2 is not a service name /,
  },
  "an uppercase name": {
    argv: ["Web"],
    error: /^::error::smoke-services: argument 1 is not a service name /,
  },
  "no name": {
    argv: [],
    error: /^::error::smoke-services: no service name was given /,
  },
};
for (const [name, { argv = NAMES, env = ENV, error }] of Object.entries(PROBLEMS)) {
  test(`${name} → exit 2, one line that names the problem, no pair and no value`, () => {
    const { code, out, err } = run(argv, env);
    assert.equal(code, 2);
    assert.deepEqual(out, []);
    assert.equal(err.length, 1);
    assert.match(err[0], error);
    for (const value of [MARKER, ...Object.values(env).filter(Boolean)]) {
      assert.equal(err[0].includes(value), false, "the line repeats no input value");
    }
  });
}

test("every problem gets its own line", () => {
  const { code, out, err } = run(NAMES, { PROD_SERVICE_ID_WEB: "not-an-id" });
  assert.equal(code, 2);
  assert.deepEqual(out, []);
  assert.deepEqual(
    err.map((line) => /PROD_SERVICE_ID_[A-Z]+/.exec(line)?.[0]),
    [
      "PROD_SERVICE_ID_BACKEND",
      "PROD_SERVICE_ID_WORKER",
      "PROD_SERVICE_ID_WEB",
      "PROD_SERVICE_ID_DOCS",
    ],
  );
});

test("run as a command: the line on stdout alone, or exit 2 with the errors on stderr alone", () => {
  const spawn = (env) =>
    spawnSync(process.execPath, [SCRIPT, ...NAMES], {
      env: { PATH: process.env.PATH, ...env },
      encoding: "utf8",
    });
  const green = spawn(ENV);
  assert.equal(green.status, 0, green.stderr);
  assert.equal(
    green.stdout,
    `backend=${IDS.backend} worker=${IDS.worker} web=${IDS.web} docs=${IDS.docs}\n`,
  );
  assert.equal(green.stderr, "");
  const { PROD_SERVICE_ID_WEB: _unset, ...withoutWeb } = ENV;
  const red = spawn(withoutWeb);
  assert.equal(red.status, 2);
  assert.equal(red.stdout, "");
  assert.match(red.stderr, /^::error::smoke-services: PROD_SERVICE_ID_WEB is not set [^\n]*\n$/);
});

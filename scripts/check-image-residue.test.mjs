// Acceptance tests for check-image-residue.mjs over a fake docker (the
// MW_RESIDUE_DOCKER seam): a clean image is 0; a residue planted in each of
// the four places — a layer's CreatedBy, Config.Env, a .npmrc anywhere under
// the walked roots, the install's records in each auth spelling — is 1 on its
// own and names the place and never the value; an empty needle or a missing
// image is 2; and the arguments the seam receives are docker's own, so the
// fake answers the questions the real daemon would.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import {
  AUTH_MARKS,
  findResidue,
  NPMRC_ROOTS,
  RECORD_PATHS,
  readImage,
  TOKEN_ARG,
  USAGE,
} from "./check-image-residue.mjs";

const SCRIPT = fileURLToPath(new URL("./check-image-residue.mjs", import.meta.url));
const NEEDLE = "canary-7f3a9c0e1b2d";

/** A fake docker: answers `history`, `inspect` and `run` from the image JSON at MW_FAKE_IMAGE and records every call. */
const FAKE_DOCKER = `
import { appendFileSync, readFileSync } from "node:fs";
const image = JSON.parse(readFileSync(process.env.MW_FAKE_IMAGE, "utf8"));
appendFileSync(process.env.MW_FAKE_CALLS, \`\${JSON.stringify(process.argv.slice(2))}\\n\`);
const [verb] = process.argv.slice(2);
if (image.broken) { process.stderr.write("daemon unreachable\\n"); process.exit(1); }
if (verb === "history") process.stdout.write(\`\${image.history.join("\\n")}\\n\`);
else if (verb === "inspect") process.stdout.write(\`\${JSON.stringify(image.env)}\\n\`);
else if (verb === "run") process.stdout.write(JSON.stringify({ npmrc: image.npmrc, files: image.files }));
else process.exit(1);
`;

/** The image the two Dockerfiles produce without arguments. */
function cleanImage() {
  return {
    history: [
      '/bin/sh -c #(nop)  CMD ["node" "server.ts"]',
      "/bin/sh -c #(nop)  ENV NODE_OPTIONS=--import ./instrument.server.mjs",
      "COPY /app ./ # buildkit",
      "/bin/sh -c #(nop)  ENV NODE_ENV=production",
      "RUN /bin/sh -c corepack enable # buildkit",
    ],
    env: ["PATH=/usr/local/bin", "NODE_ENV=production", "PORT=3000"],
    npmrc: [],
    files: {
      "/app/pnpm-lock.yaml": "lockfileVersion: '9.0'\nimporters:\n  apps/web: {}\n",
      "/app/node_modules/.modules.yaml": "layoutVersion: 5\n",
      "/app/node_modules/.pnpm/lock.yaml": "lockfileVersion: '9.0'\n",
      "/app/apps/web/package.json": '{ "name": "@matchwire/web" }\n',
      "/app/apps/backend/package.json": null,
    },
  };
}

function withSeam(t, image) {
  const dir = mkdtempSync(join(tmpdir(), "image-residue-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const seam = join(dir, "fake-docker.mjs");
  writeFileSync(seam, FAKE_DOCKER);
  const imageFile = join(dir, "image.json");
  writeFileSync(imageFile, JSON.stringify(image));
  const calls = join(dir, "calls.ndjson");
  writeFileSync(calls, "");
  const env = {
    ...process.env,
    MW_RESIDUE_DOCKER: seam,
    MW_FAKE_IMAGE: imageFile,
    MW_FAKE_CALLS: calls,
  };
  return { env, calls: () => readFileSync(calls, "utf8").trim().split("\n").map(JSON.parse) };
}

function invoke(env, args, needle = NEEDLE) {
  return spawnSync(process.execPath, [SCRIPT, ...args], {
    env: { ...env, MW_RESIDUE_NEEDLE: needle },
    encoding: "utf8",
  });
}

test("a clean image is 0 and the report counts what was read", (t) => {
  const { env, calls } = withSeam(t, cleanImage());
  const run = invoke(env, ["matchwire-web:verify"]);
  assert.equal(run.status, 0, run.stderr);
  assert.match(run.stdout, /matchwire-web:verify: no token residue — 5 layers, 3 env entries/);
  assert.match(run.stdout, /no \.npmrc under \/root \/home \/app, 4 records read/);
  assert.equal(run.stderr, "");
  // docker's own questions, in order: the layers, the environment, the files.
  const [history, inspect, docker] = calls();
  assert.deepEqual(history, [
    "history",
    "--no-trunc",
    "--format",
    "{{.CreatedBy}}",
    "matchwire-web:verify",
  ]);
  assert.deepEqual(inspect, [
    "inspect",
    "--format",
    "{{json .Config.Env}}",
    "matchwire-web:verify",
  ]);
  assert.deepEqual(docker.slice(0, 9), [
    "run",
    "--rm",
    "--user",
    "root",
    "--entrypoint",
    "node",
    "-e",
    "NODE_OPTIONS=",
    "matchwire-web:verify",
  ]);
  assert.equal(docker[9], "-e");
  // The in-image script walks the roots for .npmrc, skipping node_modules, and reads every record.
  assert.ok(docker[10].includes(JSON.stringify(NPMRC_ROOTS)), "the walked roots");
  assert.ok(
    docker[10].includes('e.name === "node_modules" ? []'),
    "a package's own .npmrc is not the build's",
  );
  assert.ok(docker[10].includes('e.name === ".npmrc"'), "the file name the walk looks for");
  for (const path of RECORD_PATHS) {
    assert.ok(docker[10].includes(JSON.stringify(path)), `the in-image script reads ${path}`);
  }
  assert.equal(docker.length, 11);
});

/** One residue per row; each must be red on its own and name its place. */
const PLANTED = [
  [
    "history: the token value in a layer",
    (i) => i.history.push(`RUN |1 X=${NEEDLE} /bin/sh -c true`),
    /history: layer 5 CreatedBy carries the token value/,
  ],
  [
    "history: the argument's name in a layer",
    (i) => i.history.push(`RUN |1 ${TOKEN_ARG}= /bin/sh -c true`),
    /history: layer 5 CreatedBy names MW_EE_REGISTRY_TOKEN/,
  ],
  [
    "env: the token value",
    (i) => i.env.push(`NPM_TOKEN=${NEEDLE}`),
    /env: an entry carries the token value/,
  ],
  [
    "env: the argument's name",
    (i) => i.env.push(`${TOKEN_ARG}=`),
    /env: MW_EE_REGISTRY_TOKEN is set/,
  ],
  [
    "npmrc: the build user's home",
    (i) => i.npmrc.push("/root/.npmrc"),
    /npmrc: \/root\/\.npmrc exists/,
  ],
  [
    "records: an _authToken line in the lockfile",
    (i) => {
      i.files["/app/pnpm-lock.yaml"] += "_authToken: x\n";
    },
    /records: \/app\/pnpm-lock\.yaml carries _auth/,
  ],
  [
    "records: a _password line in pnpm's ledger",
    (i) => {
      i.files["/app/node_modules/.modules.yaml"] += "//r/:_password: x\n";
    },
    /records: \/app\/node_modules\/\.modules\.yaml carries _password/,
  ],
  [
    "records: the token value in pnpm's ledger",
    (i) => {
      i.files["/app/node_modules/.modules.yaml"] += `${NEEDLE}\n`;
    },
    /records: \/app\/node_modules\/\.modules\.yaml carries the token value/,
  ],
];

for (const [name, plant, expected] of PLANTED) {
  test(`${name} — red on its own, the place named and the value withheld`, (t) => {
    const image = cleanImage();
    plant(image);
    const { env } = withSeam(t, image);
    const run = invoke(env, ["matchwire-web:verify"]);
    assert.equal(run.status, 1);
    assert.match(run.stderr, /^::error::matchwire-web:verify: /m);
    assert.match(run.stderr, expected);
    assert.equal(run.stderr.trim().split("\n").length, 1, "exactly one finding");
    assert.equal(run.stderr.includes(NEEDLE), false, "the value never appears in the report");
    assert.equal(run.stdout, "");
  });
}

test("findResidue reports every place at once and nothing on a clean image", () => {
  const image = cleanImage();
  assert.deepEqual(findResidue(image, NEEDLE), []);
  for (const [, plant] of PLANTED) plant(image);
  assert.equal(findResidue(image, NEEDLE).length, PLANTED.length);
  assert.deepEqual(AUTH_MARKS, ["_auth", "_password"]);
});

test("an empty needle, a missing image or an extra argument is usage, exit 2", (t) => {
  const { env } = withSeam(t, cleanImage());
  for (const [args, needle] of [
    [["matchwire-web:verify"], ""],
    [[], NEEDLE],
    [["matchwire-web:verify", "extra"], NEEDLE],
  ]) {
    const run = invoke(env, args, needle);
    assert.equal(run.status, 2, JSON.stringify(args));
    assert.equal(run.stderr.trim(), USAGE);
  }
  assert.equal(readFileSync(env.MW_FAKE_CALLS, "utf8"), "", "docker is never asked");
});

test("a daemon that cannot answer is 2, not clean", (t) => {
  const { env } = withSeam(t, { ...cleanImage(), broken: true });
  const run = invoke(env, ["matchwire-web:verify"]);
  assert.equal(run.status, 2);
  assert.match(
    run.stderr,
    /::error::matchwire-web:verify: docker history --no-trunc failed: daemon unreachable/,
  );
});

test("readImage hands the parsed answers back", () => {
  const image = cleanImage();
  const answers = {
    history: `${image.history.join("\n")}\n`,
    inspect: `${JSON.stringify(image.env)}\n`,
    run: JSON.stringify({ npmrc: image.npmrc, files: image.files }),
  };
  const run = (args) => ({ status: 0, stdout: answers[args[0]], stderr: "" });
  assert.deepEqual(readImage("x", run), {
    history: image.history,
    env: image.env,
    npmrc: image.npmrc,
    files: image.files,
  });
  // `Config.Env` is `null` on an image without ENV — read as no entries.
  assert.deepEqual(
    readImage("x", (args) => ({
      status: 0,
      stdout: args[0] === "inspect" ? "null\n" : answers[args[0]],
      stderr: "",
    })).env,
    [],
  );
});

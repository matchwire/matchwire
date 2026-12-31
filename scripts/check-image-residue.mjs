// Does a built image carry the registry token? `MW_RESIDUE_NEEDLE=<token value>
// node scripts/check-image-residue.mjs <image>` reads the final image the way a
// person who holds it could — its layer history, its environment and its
// files — and answers with an exit code: 0 nothing of the token in it, 1 a
// residue (each one named with `::error::`), 2 the image could not be read or
// the call was wrong.
//
// The token enters the build as `ARG MW_EE_REGISTRY_TOKEN` of the
// `ee-install` stage (ADR-0249), the one stage that declares it; the `build`
// stage takes that stage's /app as files and the runner takes the `build`
// stage's. Four places would carry it into the image if that stage leaked:
// the `CreatedBy` of a layer (BuildKit records an ARG a RUN could see as
// `|n NAME=value` in the stage's history, so the runner stage must declare
// none), `Config.Env` (an ENV of the token or its name), a `.npmrc` anywhere
// under a home directory or the tree (the file that names the token variable),
// and the install's own records — the lockfile, pnpm's module ledgers and the
// app manifests — should pnpm ever write an auth line or a resolved URL
// carrying the value. The needle arrives through the environment, never an
// argument, so the value is on no command line and in no log; the findings
// name the place, never the value.
//
// `docker.yml` runs this twice per image: on PRs with a canary value
// built in as the token (no secret needed), and on `main`, when the registry
// secret and the version exist, with the real token after an EE build. MW_RESIDUE_DOCKER
// is the test seam (the `MW_*_CHECK_ROOT` shape): a script run in place of
// `docker`, receiving docker's own arguments.
import { spawnSync } from "node:child_process";
import process from "node:process";
import { fileURLToPath } from "node:url";

/** The build argument whose value and name must not outlive the `ee-install` stage. */
export const TOKEN_ARG = "MW_EE_REGISTRY_TOKEN";

/**
 * Where a `.npmrc` could land, walked whole: every home directory and the
 * tree. A `node_modules` directory is skipped on the walk — a published
 * package may ship its author's `.npmrc`, which nothing in the image reads —
 * so the walk names only a file the build itself could have written.
 */
export const NPMRC_ROOTS = ["/root", "/home", "/app"];

/** The install's records: what pnpm writes when a dependency is added. */
export const RECORD_PATHS = [
  "/app/pnpm-lock.yaml",
  "/app/node_modules/.modules.yaml",
  "/app/node_modules/.pnpm/lock.yaml",
  "/app/apps/web/package.json",
  "/app/apps/backend/package.json",
];

/** The spellings an npm auth line carries, whatever its value: `_auth=`, `_authToken=`, `:_password=`. */
export const AUTH_MARKS = ["_auth", "_password"];

/** Run inside the image: every `.npmrc` under the roots, and the records' text (`null` for an absent file). */
const INSPECT_SCRIPT = [
  'const fs = require("node:fs"); const path = require("node:path");',
  'const walk = (dir) => { let entries; try { entries = fs.readdirSync(dir, { withFileTypes: true }); } catch { return []; } return entries.flatMap((e) => e.name === "node_modules" ? [] : e.isDirectory() ? walk(path.join(dir, e.name)) : e.name === ".npmrc" ? [path.join(dir, e.name)] : []); };',
  `const npmrc = ${JSON.stringify(NPMRC_ROOTS)}.flatMap(walk).sort();`,
  `const files = Object.fromEntries(${JSON.stringify(RECORD_PATHS)}.map((p) => { try { return [p, fs.readFileSync(p, "utf8")]; } catch { return [p, null]; } }));`,
  "process.stdout.write(JSON.stringify({ npmrc, files }));",
].join(" ");

/** `docker <args>` — or the seam script with the same arguments — as `{ status, stdout, stderr }`. */
export function runDocker(args, seam = process.env.MW_RESIDUE_DOCKER) {
  const [file, argv] = seam ? [process.execPath, [seam, ...args]] : ["docker", args];
  const child = spawnSync(file, argv, { encoding: "utf8", maxBuffer: 256 * 1024 * 1024 });
  if (child.error) return { status: null, stdout: "", stderr: child.error.message };
  return { status: child.status, stdout: child.stdout ?? "", stderr: child.stderr ?? "" };
}

class ReadError extends Error {}

function read(args, run) {
  const out = run(args);
  if (out.status !== 0) {
    throw new ReadError(`docker ${args.slice(0, 2).join(" ")} failed: ${out.stderr.trim()}`);
  }
  return out.stdout;
}

/**
 * Everything the check reads from one image: the layers' `CreatedBy` lines,
 * `Config.Env`, the `.npmrc` files found under the roots, and the records'
 * text. Throws a `ReadError` when docker cannot answer.
 */
export function readImage(image, run = runDocker) {
  const history = read(["history", "--no-trunc", "--format", "{{.CreatedBy}}", image], run)
    .split("\n")
    .filter((line) => line !== "");
  const env = JSON.parse(read(["inspect", "--format", "{{json .Config.Env}}", image], run)) ?? [];
  // `--user root` because the build user's home is readable by root alone;
  // `--entrypoint node` because the image's own command is the app; an empty
  // NODE_OPTIONS because the web image preloads its Sentry instrument there.
  const inspected = JSON.parse(
    read(
      [
        "run",
        "--rm",
        "--user",
        "root",
        "--entrypoint",
        "node",
        "-e",
        "NODE_OPTIONS=",
        image,
        "-e",
        INSPECT_SCRIPT,
      ],
      run,
    ),
  );
  return { history, env, npmrc: inspected.npmrc, files: inspected.files };
}

/**
 * The residues in what was read, each a line naming the place — never the
 * value. Empty when the image is clean.
 */
export function findResidue({ history, env, npmrc, files }, needle) {
  const found = [];
  history.forEach((line, index) => {
    if (line.includes(needle)) {
      found.push(`history: layer ${index} CreatedBy carries the token value`);
    }
    if (line.includes(TOKEN_ARG))
      found.push(`history: layer ${index} CreatedBy names ${TOKEN_ARG}`);
  });
  for (const entry of env) {
    if (entry.includes(needle)) found.push("env: an entry carries the token value");
    if (entry.startsWith(`${TOKEN_ARG}=`)) found.push(`env: ${TOKEN_ARG} is set`);
  }
  for (const path of npmrc) found.push(`npmrc: ${path} exists`);
  for (const [path, text] of Object.entries(files)) {
    if (text === null) continue;
    for (const mark of AUTH_MARKS) {
      if (text.includes(mark)) found.push(`records: ${path} carries ${mark}`);
    }
    if (text.includes(needle)) found.push(`records: ${path} carries the token value`);
  }
  return found;
}

export const USAGE =
  "usage: MW_RESIDUE_NEEDLE=<token value> node scripts/check-image-residue.mjs <image>";

/** The CLI: 0 clean, 1 residue, 2 unreadable or misused. */
export function main(argv, env = process.env, run = runDocker) {
  const [image, ...rest] = argv;
  const needle = env.MW_RESIDUE_NEEDLE ?? "";
  if (!image || rest.length > 0 || needle === "") {
    process.stderr.write(`${USAGE}\n`);
    return 2;
  }
  let read;
  try {
    read = readImage(image, run);
  } catch (error) {
    if (!(error instanceof ReadError)) throw error;
    process.stderr.write(`::error::${image}: ${error.message}\n`);
    return 2;
  }
  const residue = findResidue(read, needle);
  for (const line of residue) process.stderr.write(`::error::${image}: ${line}\n`);
  if (residue.length > 0) return 1;
  const records = Object.values(read.files).filter((text) => text !== null).length;
  process.stdout.write(
    `${image}: no token residue — ${read.history.length} layers, ${read.env.length} env entries, no .npmrc under ${NPMRC_ROOTS.join(" ")}, ${records} records read\n`,
  );
  return 0;
}

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) {
  process.exit(main(process.argv.slice(2)));
}

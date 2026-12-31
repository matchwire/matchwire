// Body of `just test-int [lane…]` (ADR-0056 Provisioning).
//
// The integration lanes run in `db-test`, the compose service with the three
// durability settings off, never in the dev `db`: the script picks the target,
// prints it, starts `db-test` when that is the target, builds what the named
// lanes import and runs each lane's `test:int` with the target as
// DATABASE_URL — the one name the harness and every child process read, so
// none of them can see another cluster.
//
// The target is MW_TEST_DATABASE_URL when set (the shell or .env; the script
// then leaves `db-test` alone), else `db-test` on 127.0.0.1:MW_TEST_DB_PORT
// (default 5433). DATABASE_URL is never read: `just` loads .env into every
// recipe, so the dev db's URL is always set and cannot select anything here.
// A bare `pnpm --filter <pkg> test:int` keeps its own resolution (DATABASE_URL
// → .env → localhost:5432) and still runs in the dev db.
//
// The lanes get the environment CI gives them, whatever the .env says
// (ADR-0125): every name the .env `just` loaded assigns is left out
// of each lane's process, also when the shell set the same name, since after
// `just` has merged the two nobody can tell which value is whose. The script
// prints how many and which, never a value. A name only the shell exported
// still reaches the lanes; to hand a lane a variable on purpose, run
// `pnpm --filter <pkg> test:int` directly. The build keeps the full
// environment.
//
// After the build, the script asks the lanes' own precondition gate which
// dependencies still have a dist older than src and rebuilds only those
// without turbo's cache — see `rebuildReplayedStale` for when that
// happens and when the step can go.
import { spawnSync } from "node:child_process";
import { existsSync, readFileSync, realpathSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import process from "node:process";
import { fileURLToPath } from "node:url";
import { parseEnv } from "node:util";
import { checkPreconditions } from "./check-int-preconditions.mjs";

const REPO_ROOT = join(dirname(fileURLToPath(import.meta.url)), "..");

/** The integration lanes in run order, with the turbo filter that builds what each imports. */
export const LANES = [
  { name: "db", build: "@matchwire/db^..." },
  { name: "rag", build: "@matchwire/rag^..." },
  { name: "jobs", build: "@matchwire/jobs^..." },
  { name: "mcp", build: "@matchwire/mcp^..." },
  { name: "backend", build: "@matchwire/backend^..." },
  { name: "web", build: "@matchwire/web" },
];

const DEFAULT_TEST_DB_PORT = "5433";

/**
 * The lanes to run from the recipe's one quoted argument (`just` hands the
 * variadic as a single word): every lane when empty, else the named ones in
 * run order. A name outside the list throws, so a typo never runs nothing green.
 */
export function selectLanes(words) {
  const names = words
    .flatMap((word) => word.split(/\s+/))
    .filter(Boolean)
    .map((name) => name.replace(/^@matchwire\//, ""));
  if (names.length === 0) return LANES;
  const unknown = names.filter((name) => !LANES.some((lane) => lane.name === name));
  if (unknown.length > 0) {
    throw new Error(
      `unknown lane ${unknown.join(", ")} — usage: just test-int [${LANES.map((l) => l.name).join("|")} …]`,
    );
  }
  return LANES.filter((lane) => names.includes(lane.name));
}

/**
 * Where the lanes run. `managed` is true when the target is `db-test`, which
 * this script may start; a URL the operator named is never touched.
 */
export function resolveTarget(env) {
  const named = env.MW_TEST_DATABASE_URL?.trim();
  if (named) return { url: named, source: "MW_TEST_DATABASE_URL", managed: false };
  const port = env.MW_TEST_DB_PORT?.trim() || DEFAULT_TEST_DB_PORT;
  return {
    url: `postgresql://matchwire:matchwire@127.0.0.1:${port}/matchwire`,
    source: `compose db-test on MW_TEST_DB_PORT, default ${DEFAULT_TEST_DB_PORT}`,
    managed: true,
  };
}

/** The URL with its password replaced, for the line the script prints. */
export function redact(url) {
  try {
    const parsed = new URL(url);
    if (parsed.password) parsed.password = "***";
    return parsed.toString();
  } catch {
    return "<unparseable URL>";
  }
}

/**
 * The .env `just` loaded: the first one walking up from the justfile's
 * directory (`dotenv-load` searches the ancestors too), or null.
 */
export function findDotenv(root, exists = existsSync) {
  let dir = resolve(root);
  for (;;) {
    const candidate = join(dir, ".env");
    if (exists(candidate)) return candidate;
    const parent = dirname(dir);
    if (parent === dir) return null;
    dir = parent;
  }
}

/**
 * The environment a lane runs with: `env` without any name `dotenvText`
 * assigns (null when there is no .env), and DATABASE_URL set to the target.
 * `withheld` lists the names left out, sorted, DATABASE_URL aside.
 */
export function laneEnv(env, dotenvText, databaseUrl) {
  const names = dotenvText === null ? [] : Object.keys(parseEnv(dotenvText));
  const childEnv = { ...env };
  for (const name of names) delete childEnv[name];
  childEnv.DATABASE_URL = databaseUrl;
  const withheld = names.filter((name) => name !== "DATABASE_URL").sort();
  return { env: childEnv, withheld };
}

/** The one line naming what was left out — names only, never a value; empty when nothing was. */
export function withheldLine(names) {
  if (names.length === 0) return "";
  const counted =
    names.length === 1 ? "1 name set in .env is" : `${names.length} names set in .env are`;
  return `test-int: ${counted} not passed to the lanes: ${names.join(", ")}\n`;
}

function spawn(file, args, env) {
  const result = spawnSync(file, args, {
    cwd: REPO_ROOT,
    stdio: "inherit",
    env,
  });
  if (result.error) {
    process.stderr.write(`test-int: \`${file}\` could not start: ${result.error.message}\n`);
    return 1;
  }
  return result.status ?? 1;
}

function startTestDb(run, env, stderr) {
  const port = env.MW_TEST_DB_PORT?.trim() || DEFAULT_TEST_DB_PORT;
  const gate = run(
    process.execPath,
    [join(REPO_ROOT, "scripts/check-db-port.mjs"), "db-test"],
    env,
  );
  if (gate !== 0) return gate;
  const up = run("docker", ["compose", "--profile", "infra", "up", "-d", "--wait", "db-test"], env);
  if (up === 0) return 0;
  const lines = [
    `test-int: could not start db-test (\`docker compose --profile infra up -d --wait db-test\` exited ${up}).`,
    "test-int: Docker not running — start it, then `just up` (or this recipe again).",
    `test-int: host port ${port} taken by something else — set MW_TEST_DB_PORT to a free port in the .env of every checkout (they share one db-test), then \`just up\`.`,
    "test-int: container not healthy — `docker compose logs db-test` says why; when its data is broken (an abrupt stop, a crash it cannot recover from), `docker compose rm -sfv db-test` discards it and the next `just test-int` starts a fresh one.",
  ];
  stderr(`${lines.join("\n")}\n`);
  return 1;
}

/**
 * Rebuild, without turbo's cache, every dependency of `lanes` whose dist the
 * lanes' precondition gate (check-int-preconditions.mjs, the same judgement)
 * still calls older than src after a build that exited 0.
 *
 * That state is a timestamp, not old code: a rebase or checkout rewrites a
 * src file with the same content, turbo's hash does not move, it answers
 * `cache hit` and leaves the dist files already in the tree as they are — so
 * dist stays older than src, the gate stops every lane that depends on the
 * package, and running the same build again hits the cache again. A src whose
 * content changed never gets here: the first build misses the cache and
 * rebuilds it. A missing dist is not handled here either; the lane's gate
 * stops on it as before, and it still stops when the rebuild left dist stale.
 *
 * `--only` keeps the forced run to the named packages: their dependencies were
 * built a moment ago and `--force` would otherwise rebuild all of them.
 *
 * Remove this step when turbo rewrites dist on every cache hit, or when the
 * gate stops reading mtimes. To find out: branch from an older main, add a
 * comment line to a file under packages/db/src, commit, build, rebase onto
 * main, build again — the step is dead when the gate then passes without it.
 */
function rebuildReplayedStale(lanes, { root, env, run, check, stdout }) {
  const stale = [
    ...new Set(
      lanes.flatMap(({ name }) =>
        check(root, `@matchwire/${name}`)
          .filter((violation) => violation.reason === "stale")
          .map((violation) => violation.package),
      ),
    ),
  ].sort();
  if (stale.length === 0) return 0;
  stdout(
    `test-int: turbo answered from its cache and left dist older than src for ${stale.join(", ")} — rebuilding without the cache\n`,
  );
  return run(
    "pnpm",
    ["turbo", "run", "build", "--force", "--only", ...stale.map((name) => `--filter=${name}`)],
    env,
  );
}

/** The recipe. `deps` replaces the machine in the spec tests. */
export function main(argv, deps = {}) {
  const {
    root = REPO_ROOT,
    env = process.env,
    findDotenv: find = findDotenv,
    readFile = (path) => readFileSync(path, "utf8"),
    run = spawn,
    checkPreconditions: check = checkPreconditions,
    stdout = (text) => process.stdout.write(text),
    stderr = (text) => process.stderr.write(text),
  } = deps;
  let lanes;
  try {
    lanes = selectLanes(argv);
  } catch (error) {
    stderr(`test-int: ${error.message}\n`);
    return 2;
  }
  // Read before anything starts: run with an unread .env, the lanes would get
  // its values again and go red without saying why.
  const dotenvPath = find(root);
  let dotenvText = null;
  if (dotenvPath !== null) {
    try {
      dotenvText = readFile(dotenvPath);
    } catch (error) {
      stderr(
        `test-int: cannot read ${dotenvPath} (${error.code ?? error.message}), so its names cannot be kept out of the lanes — make it readable, then run this recipe again.\n`,
      );
      return 1;
    }
  }
  const target = resolveTarget(env);
  const lane = laneEnv(env, dotenvText, target.url);
  stdout(`test-int: integration tests run in ${redact(target.url)} (${target.source})\n`);
  stdout(withheldLine(lane.withheld));
  if (target.managed) {
    const started = startTestDb(run, env, stderr);
    if (started !== 0) return started;
  }
  const build = run(
    "pnpm",
    ["turbo", "run", "build", ...lanes.map((l) => `--filter=${l.build}`)],
    env,
  );
  if (build !== 0) return build;
  const rebuilt = rebuildReplayedStale(lanes, { root, env, run, check, stdout });
  if (rebuilt !== 0) return rebuilt;
  for (const { name } of lanes) {
    const status = run("pnpm", ["--filter", `@matchwire/${name}`, "test:int"], lane.env);
    if (status !== 0) return status;
  }
  return 0;
}

const mainModulePath = realpathSync(process.argv[1] ?? "");
if (mainModulePath === realpathSync(fileURLToPath(import.meta.url))) {
  process.exit(main(process.argv.slice(2)));
}

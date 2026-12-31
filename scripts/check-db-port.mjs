// Compose can recreate a shared database when another checkout resolves a different port,
// interrupting active connections or dropping test databases. Check only services this
// recipe starts. Ask Compose for both intended and published ports so its own precedence
// rules apply. Refuse a mismatch unless the operator sets MW_SKIP_DB_PORT_CHECK=1 to
// recreate the service deliberately. If Compose itself fails, let the following up
// command report the underlying error (ADR-0055).
import { spawnSync } from "node:child_process";
import { realpathSync } from "node:fs";
import process from "node:process";
import { fileURLToPath } from "node:url";

const COMPOSE_LABEL = "docker compose";
const DB_CONTAINER_PORT = 5432;

/** The services this gate knows, with the variable that moves each host port. */
export const SERVICES = {
  db: { portVar: "MW_DB_PORT", defaultPort: 5432, label: "shared db" },
  "db-test": { portVar: "MW_TEST_DB_PORT", defaultPort: 5433, label: "shared test db" },
};

/**
 * The host port this checkout intends for a service, from
 * `docker compose --profile infra config --format json`. Null when the config
 * has no such service or no mapping onto the container's 5432.
 */
export function intendedPort(config, service = "db") {
  const ports = config?.services?.[service]?.ports;
  if (!Array.isArray(ports)) return null;
  for (const entry of ports) {
    if (Number(entry?.target) !== DB_CONTAINER_PORT) continue;
    const published = Number(entry.published);
    return Number.isInteger(published) && published > 0 ? published : null;
  }
  return null;
}

/**
 * The RUNNING container of a service, from the rows of
 * `docker compose ps --all --format json <services…>`: its name and the host port it
 * publishes for its 5432 — null when no running db row publishes one (no
 * publisher, or the `PublishedPort: 0` compose prints for a port that is only
 * exposed). Rows that are not running (`exited`, `created`, …) or belong to
 * another service give null: a stopped or half-created container is recovered
 * by compose starting it, so the gate must not guard it.
 */
export function runningDb(rows, service = "db") {
  if (!Array.isArray(rows)) return null;
  const running = rows.filter((r) => r?.Service === service && r?.State === "running");
  for (const row of running) {
    const publishers = Array.isArray(row.Publishers) ? row.Publishers : [];
    for (const publisher of publishers) {
      if (Number(publisher?.TargetPort) !== DB_CONTAINER_PORT) continue;
      const published = Number(publisher.PublishedPort);
      if (Number.isInteger(published) && published > 0) return { name: row.Name, published };
    }
  }
  return running.length > 0 ? { name: running[0].Name, published: null } : null;
}

/**
 * `compose ps --format json` prints one object per line (a JSON array on older
 * releases); an empty output means no container at all.
 */
export function parsePsOutput(text) {
  const trimmed = text.trim();
  if (trimmed === "") return [];
  if (trimmed.startsWith("[")) {
    const parsed = JSON.parse(trimmed);
    if (!Array.isArray(parsed)) throw new Error("ps output is not an array");
    return parsed;
  }
  return trimmed.split(/\r?\n/).map((line) => JSON.parse(line));
}

/** Run one compose subcommand; returns its stdout or throws a one-line reason. */
function runCompose(subcommand) {
  const override = process.env.MW_DB_PORT_CHECK_COMPOSE_CMD;
  const [file, ...args] = (override || COMPOSE_LABEL).split(/\s+/).filter(Boolean);
  const result = spawnSync(file, [...args, ...subcommand], { encoding: "utf8" });
  const label = `\`${COMPOSE_LABEL} ${subcommand.join(" ")}\``;
  if (result.error) throw new Error(`${label} could not start: ${result.error.message}`);
  if (result.status !== 0) {
    const stderr = (result.stderr ?? "").trim().split(/\r?\n/)[0] ?? "";
    throw new Error(`${label} exited ${result.status}${stderr ? `: ${stderr}` : ""}`);
  }
  return result.stdout ?? "";
}

export function refusalMessage({ container, observed, intended, service = "db" }) {
  const { portVar, defaultPort, label } = SERVICES[service];
  const users =
    service === "db"
      ? "disconnecting every other checkout's DATABASE_URL"
      : "dropping the databases of every other checkout's running `just test-int`";
  const fix =
    service === "db"
      ? `set ${portVar}=${observed} in this checkout's .env (or unset it when ${observed} is the default) and point DATABASE_URL's port at ${observed} too; nothing derives one from the other.`
      : `set ${portVar}=${observed} in this checkout's .env (or unset it when ${observed} is the default); \`just test-int\` derives its URL from it.`;
  return [
    `check-db-port: refusing to run \`${COMPOSE_LABEL} up\` — the ${label} container ${container} is running with host port ${observed}, but this checkout resolves ${portVar} to ${intended} (compose reads it from this checkout's .env or the shell; unset means ${defaultPort}).`,
    `check-db-port: compose would RECREATE ${container} on port ${intended} — stopping at \`Created\` when ${intended} is taken, or moving the ${label}'s port and ${users} (ADR-0055).`,
    `check-db-port: fix — ${fix}`,
    `check-db-port: to move the ${label}'s port on purpose, prefix the command with MW_SKIP_DB_PORT_CHECK=1.`,
  ].join("\n");
}

function unpublishedRefusalMessage({ container, intended, service }) {
  const { portVar, defaultPort, label } = SERVICES[service];
  const also = service === "db" ? ` (and DATABASE_URL's port)` : "";
  return [
    `check-db-port: refusing to run \`${COMPOSE_LABEL} up\` — the ${label} container ${container} is running without a host port, but this checkout's compose config publishes ${service} on host port ${intended} (${portVar} from this checkout's .env or the shell; unset means ${defaultPort}).`,
    `check-db-port: compose would RECREATE ${container} to publish ${intended} — it stops at \`Created\` when something else holds ${intended}, and the ${label} stays down for every checkout until it is started again (ADR-0055).`,
    `check-db-port: fix — \`docker ps --filter publish=${intended}\` shows what holds the port; free it, or set ${portVar}${also} to a free one.`,
    `check-db-port: then recreate the ${label} on purpose by prefixing the command with MW_SKIP_DB_PORT_CHECK=1 — this replaces the container every checkout shares.`,
  ].join("\n");
}

/** The refusal for one service, or null when its running container agrees with the config. */
export function judgeService(config, rows, service) {
  const running = runningDb(rows, service);
  if (running === null) return null;
  const container = running.name ?? `${service} container`;
  const observed = running.published;
  if (observed === null) {
    const intended = intendedPort(config, service);
    if (intended === null) return null;
    return unpublishedRefusalMessage({ container, intended, service });
  }
  const intended = intendedPort(config, service) ?? SERVICES[service].defaultPort;
  if (observed === intended) return null;
  return refusalMessage({ container, observed, intended, service });
}

function main(argv) {
  const services = argv.length > 0 ? argv : Object.keys(SERVICES);
  const unknown = services.filter((service) => !Object.hasOwn(SERVICES, service));
  if (unknown.length > 0) {
    process.stderr.write(
      `check-db-port: unknown service ${unknown.join(", ")} — usage: check-db-port.mjs [${Object.keys(SERVICES).join("|")}…] (no argument: all of them)\n`,
    );
    return 2;
  }
  if (process.env.MW_SKIP_DB_PORT_CHECK === "1") return 0;
  let config;
  let rows;
  try {
    config = JSON.parse(runCompose(["--profile", "infra", "config", "--format", "json"]));
    rows = parsePsOutput(runCompose(["ps", "--all", "--format", "json", ...services]));
  } catch (error) {
    process.stderr.write(
      `check-db-port: warning — could not read the shared databases' ports (${error.message}); skipping the gate, \`${COMPOSE_LABEL} up\` reports the real failure.\n`,
    );
    return 0;
  }
  const refusals = services.map((service) => judgeService(config, rows, service)).filter(Boolean);
  if (refusals.length === 0) return 0;
  process.stderr.write(`${refusals.join("\n")}\n`);
  return 1;
}

// realpath both sides (the check-int-preconditions idiom): argv[1] is not
// resolved while import.meta.url is, and a guard that misses here makes the
// gate exit 0 in silence — its worst failure shape.
const mainModulePath = realpathSync(process.argv[1] ?? "");
if (mainModulePath === realpathSync(fileURLToPath(import.meta.url))) {
  process.exit(main(process.argv.slice(2)));
}

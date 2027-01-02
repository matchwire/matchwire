// The container assembly every isolated reader shares (ADR-0209 rules 2 and
// 3): `runIsolatedReader` is handed material as a directory, a copy of a tree
// as a tar file, and optionally a procedure, and runs an agent on them in a
// container that is given no host path, no credential and two ways out — the
// relays in ../update-reader/. What it reads cannot decide what it is: the
// caller is a model-free process that chose all of it.
//
// It returns the agent's two words (`verdict`, `reason`), the bytes of the
// difference the agent left in the copy, the records of the run and three
// measures of it that the agent cannot lower: the seconds its container ran,
// by this process's clock, and how many requests each relay sent on, counted
// from the lines the relay itself printed. It writes no pair: the caller seals one in its own form and reads it back with
// its own reading (`readUpdateVerdict` for the update reader).
//
// Node built-ins and this package's own modules only.
import { spawnSync } from "node:child_process";
import { createHash, randomBytes } from "node:crypto";
import { closeSync, mkdtempSync, openSync, readdirSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, isAbsolute, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { PATCH_MAX_BYTES, VERDICT_MAX_BYTES } from "./update-verdict.mjs";

export const IMAGE_DIR = resolve(dirname(fileURLToPath(import.meta.url)), "..", "update-reader");
/** Where a procedure the caller hands over is placed, read-only to the agent. */
export const PROMPT_PATH = "/in/PROMPT.md";
const RUN_MINUTES = 45;
const STEP_MINUTES = 20;
const CONFINED = ["--cap-drop", "ALL", "--security-opt", "no-new-privileges"];
// The command whose output `update-verdict.mjs` reads, against the copy's one commit.
const SEAL_DIFF =
  'git add -A && git -c core.quotePath=false diff --cached --binary --full-index --no-color --no-ext-diff --no-textconv --no-renames "$1"';

export function defaultRun(command, args, options = {}) {
  const stdin = options.stdinFile ? openSync(options.stdinFile, "r") : "ignore";
  try {
    return spawnSync(command, args, {
      env: options.env ?? process.env,
      stdio: [stdin, "pipe", "pipe"],
      maxBuffer: options.maxBuffer ?? 64 * 1024 * 1024,
      // SIGKILL: a child that ignores SIGTERM would outlast its limit.
      timeout: options.timeout ?? STEP_MINUTES * 60_000,
      killSignal: "SIGKILL",
    });
  } finally {
    if (stdin !== "ignore") closeSync(stdin);
  }
}

/** The image's tag: its directory's bytes, so a changed file builds a new image. */
function imageTag() {
  const hash = createHash("sha256");
  for (const name of readdirSync(IMAGE_DIR).sort()) {
    hash.update(name).update(readFileSync(join(IMAGE_DIR, name)));
  }
  return `matchwire-update-reader:${hash.digest("hex").slice(0, 12)}`;
}

/**
 * `run` behind one check: a command that errors or ends outside `statuses`
 * throws. The error's `step` is the command with its first three arguments,
 * an absolute path among them written as `<path>`, and how it ended;
 * `printed` is the last line the command wrote, which is joined to the
 * message only while `withheld()` is false.
 */
export function strictRunner(run, withheld = () => false) {
  return (command, args, statuses = [0], options = {}) => {
    const result = run(command, args, options);
    if (result.error || !statuses.includes(result.status)) {
      const printed = (result.stderr?.toString() ?? "").trim().split("\n").at(-1).slice(0, 200);
      const named = args.slice(0, 3).map((arg) => (isAbsolute(arg) ? "<path>" : arg));
      const step = `${command} ${named.join(" ")} ended ${result.error?.code ?? result.status}`;
      const error = new Error(`${step}: ${withheld() ? "(output withheld)" : printed}`);
      error.step = step;
      throw error;
    }
    return result;
  };
}

/**
 * How many lines of what a relay printed on its standard output are a JSON
 * object that `counted` takes. A relay writes each record as one line of
 * `JSON.stringify`, so the agent chooses values inside a line and never the
 * number of lines or their keys; a line that is anything else is not counted.
 */
function countRecords(stdout, counted) {
  let count = 0;
  for (const line of String(stdout ?? "").split("\n")) {
    let entry;
    try {
      entry = JSON.parse(line);
    } catch {
      continue;
    }
    if (typeof entry === "object" && entry !== null && counted(entry)) count += 1;
  }
  return count;
}
/** The model relay's record of a request it forwarded and whose answer began. */
const forwardedToModel = (entry) => typeof entry.received === "number";
/** The egress relay's record of a read it sent to the registry, not of one it refused. */
const sentToRegistry = (entry) => typeof entry.status === "number" && !("refused" in entry);

/** A failure whose one line is a fixed sentence, so it is its own `step`. */
function fixed(sentence) {
  const error = new Error(sentence);
  error.step = sentence;
  return error;
}

/**
 * Runs one agent on the material and the copy, and takes everything down.
 *
 * @param {object} reader
 * @param {string} reader.name the start of every container, network and volume name
 * @param {string} reader.materialDir a directory whose files become the read-only `/in`
 * @param {string} reader.copyTar a tar file of the tree that becomes `/work`, as one commit
 * @param {string} reader.model the one model the relay forwards for
 * @param {string} reader.key the model's key
 * @param {string} [reader.promptFile] the procedure, placed at `/in/PROMPT.md`;
 *   without one the agent runs on the procedure the image holds
 * @param {string} [reader.upstream] where the model relay forwards to, when not the default
 * @param {{run?: typeof defaultRun, env?: NodeJS.ProcessEnv, now?: () => number}} [seams]
 *   `env` is what every child is started with, and does not hold the key;
 *   `now` is the clock, in milliseconds
 * @returns {{ok: true, answer: {verdict: unknown, reason: unknown}, patch: Buffer, records: string,
 *   measures: {agentSeconds: number, modelRequests: number, registryRequests: number} | null}
 *   | {ok: false, failure: string, step: string, records: string}}
 *   `measures` is null when a relay's output could not be read: a count
 *   that was not taken is not written as 0. `agentSeconds` is the time
 *   between starting the agent's container and its return, without the
 *   image's build and the relays' start. `modelRequests` is the requests the
 *   model relay forwarded and got the start of an answer to;
 *   `registryRequests` is the reads the egress relay sent to the registry.
 *   The agent can raise the two counts by sending requests and cannot lower
 *   them, so 0 registry requests says that no install was tried.
 *   `failure` is one line and can carry what a command printed before the
 *   agent ran, or a host path; `step` is the same failure as a fixed sentence,
 *   a command with its exit status, or the kind of an error, and nothing else.
 *   `records` is what the agent and the relays printed, empty when no agent ran.
 */
export function runIsolatedReader(
  { name, materialDir, copyTar, model, key, promptFile, upstream },
  { run = defaultRun, env = process.env, now = Date.now } = {},
) {
  // Once the agent has run, what a command prints can be the agent's words
  // (the copy's git configuration is the agent's to write), so from then on a
  // failure is reported by its exit status alone.
  let agentRan = false;
  const must = strictRunner(run, () => agentRan);
  const id = `${name}-${randomBytes(4).toString("hex")}`;
  const names = {
    inner: `${id}-inner`,
    outer: `${id}-outer`,
    work: `${id}-work`,
    in: `${id}-in`,
    out: `${id}-out`,
  };
  const containers = [`${id}-egress`, `${id}-model`, `${id}-agent`, `${id}-step`];
  const scratch = mkdtempSync(join(tmpdir(), `${name}-`));
  const docker = (args, statuses, options) => must("docker", args, statuses, options);
  const image = imageTag();
  // No part of this run mounts a host path: the copy and the material enter
  // the volumes as tar streams, and what comes back is read from a
  // container's standard output.
  const offline = (mounts, script, options, ...args) =>
    docker(
      [
        "run",
        "--rm",
        "-i",
        "--name",
        containers[3],
        "--network",
        "none",
        ...CONFINED,
        ...mounts.flatMap((mount) => ["-v", mount]),
      ].concat(["--entrypoint", "sh", image, "-c", script, "sh", ...args]),
      [0],
      options,
    );
  let records = "";
  // An interrupt ends the running child, not this process, so the cleanup
  // below still runs and no relay is left holding the key.
  const interrupted = () => {};
  process.on("SIGINT", interrupted);
  process.on("SIGTERM", interrupted);
  try {
    must("tar", ["-cf", join(scratch, "in.tar"), "-C", materialDir, "."], [0], {
      env: { ...env, COPYFILE_DISABLE: "1" },
    });

    if (run("docker", ["image", "inspect", image]).status !== 0) {
      docker(["build", "--quiet", "--tag", image, IMAGE_DIR], [0], { timeout: 60 * 60_000 });
    }
    // Two /28 networks under 10.213.0.0/16, named outright: a machine that has
    // spent docker's own address pools refuses a network that names none.
    const [third, fourth] = randomBytes(2);
    const subnet = (block) => `10.213.${third}.${((fourth >> 5) * 2 + block) * 16}/28`;
    docker(["network", "create", "--internal", "--subnet", subnet(0), names.inner]);
    docker(["network", "create", "--subnet", subnet(1), names.outer]);
    for (const volume of [names.work, names.in, names.out]) docker(["volume", "create", volume]);
    offline([`${names.in}:/in`], "tar -xf - -C /in", { stdinFile: join(scratch, "in.tar") });
    if (promptFile) {
      // The procedure goes in after the material, so the material cannot hold
      // the file the agent is started on.
      offline([`${names.in}:/in`], 'cat > "$1"', { stdinFile: promptFile }, PROMPT_PATH);
    }
    // The copy is one commit of the tree, in a repository that has no
    // history, no remote and no configuration of the maintainer's.
    const commit = offline(
      [`${names.work}:/work`],
      "tar -xf - -C /work && git init -q --object-format=sha1 -b copy && git add -A -f && git -c user.name=copy -c user.email=copy@invalid commit -q -m copy && git rev-parse HEAD",
      { stdinFile: copyTar },
    )
      .stdout.toString()
      .trim();

    const relay = (relayName, alias, script, relayEnv = {}) => {
      const variables = Object.keys(relayEnv).flatMap((variable) => ["-e", variable]);
      docker(
        [
          "run",
          "-d",
          "--name",
          relayName,
          "--network",
          names.outer,
          ...CONFINED,
          "--memory",
          "512m",
          ...variables,
        ].concat(["--entrypoint", "node", image, `/opt/update-reader/${script}`]),
        [0],
        { env: { ...env, ...relayEnv } },
      );
      docker(["network", "connect", "--alias", alias, names.inner, relayName]);
    };
    // This one forwards reads to the package registry and nothing else.
    relay(containers[0], "egress", "egress-proxy.mjs");
    // The key reaches the relay's container alone, through the docker client's
    // environment and never through an argument.
    relay(containers[1], "model", "model-relay.mjs", {
      MODEL_KEY: key.trim(),
      MODEL_ALLOW: model,
      ...(upstream ? { MODEL_UPSTREAM: upstream } : {}),
    });
    // Claude Code shapes its request by the kind of credential it believes it
    // holds, so the placeholder takes the name of the real key's kind.
    const placeholder = key.trim().startsWith("sk-ant-oat")
      ? "CLAUDE_CODE_OAUTH_TOKEN"
      : "ANTHROPIC_API_KEY";
    const inside = {
      [placeholder]: "placeholder-the-relay-holds-the-key",
      ANTHROPIC_BASE_URL: "http://model:8080",
      UPDATE_READER_MODEL: model,
      ANTHROPIC_DEFAULT_HAIKU_MODEL: model,
      ANTHROPIC_SMALL_FAST_MODEL: model,
      HTTPS_PROXY: "http://egress:3128",
      HTTP_PROXY: "http://egress:3128",
      NO_PROXY: "model",
      // The egress relay ends TLS for the registry with this certificate of the
      // image. The agent's container alone is told to trust it.
      NODE_EXTRA_CA_CERTS: "/opt/update-reader/registry.crt",
      // An install or a gate outlasts Claude Code's two-minute default for a
      // command, after which it would go on without the command's result.
      BASH_DEFAULT_TIMEOUT_MS: "900000",
      BASH_MAX_TIMEOUT_MS: "1800000",
      ...(promptFile ? { READER_PROMPT_FILE: PROMPT_PATH } : {}),
    };
    agentRan = true;
    const started = now();
    const agent = run(
      "docker",
      ["run", "--name", containers[2], "--network", names.inner, ...CONFINED]
        .concat(["--memory", "4g", "--pids-limit", "2048"])
        // Docker answers the relays' names itself and would pass any other name
        // on to this resolver, where nothing listens.
        .concat(["--dns", "127.0.0.1"])
        .concat([
          "-v",
          `${names.work}:/work`,
          "-v",
          `${names.in}:/in:ro`,
          "-v",
          `${names.out}:/out`,
        ])
        .concat(
          Object.entries(inside).flatMap(([variable, value]) => ["-e", `${variable}=${value}`]),
          image,
        ),
      { timeout: RUN_MINUTES * 60_000 },
    );
    const agentSeconds = Math.round((now() - started) / 1000);
    run("docker", ["kill", containers[2]]);
    const said = (result) => `${result.stdout ?? ""}${result.stderr ?? ""}`;
    const [egress, relayed] = containers
      .slice(0, 2)
      .map((relayName) => run("docker", ["logs", relayName]));
    records = [
      `agent: ended ${agent.error?.code ?? agent.status}\n${said(agent)}`,
      `${containers[0]}:\n${said(egress)}`,
      `${containers[1]}:\n${said(relayed)}`,
    ].join("\n");
    // `docker logs` keeps the relay's two streams apart, and only the standard
    // output is counted.
    const logsRead = [egress, relayed].every((logs) => !logs.error && logs.status === 0);
    const measures = logsRead
      ? {
          agentSeconds,
          modelRequests: countRecords(relayed.stdout, forwardedToModel),
          registryRequests: countRecords(egress.stdout, sentToRegistry),
        }
      : null;

    const answerBytes = offline(
      [`${names.out}:/out:ro`],
      '[ "$(ls -A /out)" = answer.json ] && [ -f /out/answer.json ] && [ ! -L /out/answer.json ] && head -c "$1" /out/answer.json',
      {},
      String(VERDICT_MAX_BYTES + 1),
    ).stdout;
    let answer;
    try {
      answer = JSON.parse(answerBytes.toString("utf8"));
    } catch {
      throw fixed("answer.json is not JSON");
    }
    if (
      Object.keys(answer ?? {})
        .sort()
        .join() !== "reason,verdict"
    ) {
      throw fixed("answer.json does not hold exactly verdict and reason");
    }
    const patch = offline(
      [`${names.work}:/work`],
      SEAL_DIFF,
      { maxBuffer: PATCH_MAX_BYTES + 1 },
      commit,
    ).stdout;
    return { ok: true, answer, patch, records, measures };
  } catch (error) {
    // An error no check above made (a file that cannot be opened, a full
    // disk) carries a host path in its message; `step` names its kind alone.
    const failure = String(error.message).split("\n")[0];
    const step = error.step ?? `an error of the kind ${error.code ?? error.name}`;
    return { ok: false, failure, step, records };
  } finally {
    run("docker", ["rm", "--force", "--volumes", ...containers]);
    run("docker", ["volume", "rm", "--force", names.work, names.in, names.out]);
    run("docker", ["network", "rm", names.inner, names.outer]);
    rmSync(scratch, { recursive: true, force: true });
    process.off("SIGINT", interrupted);
    process.off("SIGTERM", interrupted);
  }
}

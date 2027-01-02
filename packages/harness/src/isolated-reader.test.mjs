// isolated-reader.mjs: the container assembly, with every child command
// replaced. The boundary itself is measured once on the built environment and
// is not a standing test (ADR-0264 rule 10); what stands here is what the
// assembly hands a container and what it hands back to its caller.
import assert from "node:assert/strict";
import { closeSync, mkdirSync, mkdtempSync, openSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, before, test } from "node:test";
import { PROMPT_PATH, runIsolatedReader } from "./isolated-reader.mjs";
import { VERDICT_MAX_BYTES } from "./update-verdict.mjs";

const KEY = "sk-ant-oat-not-a-key";
const MARK = "MARK-the-agent-wrote-this";
let root;
before(() => {
  root = mkdtempSync(join(tmpdir(), "mw-isolated-reader-test-"));
  mkdirSync(join(root, "material"));
  writeFileSync(join(root, "material", "event.json"), "{}\n");
  writeFileSync(join(root, "copy.tar"), "");
  writeFileSync(join(root, "PROMPT.md"), "Read /in.\n");
});
after(() => rmSync(root, { recursive: true, force: true }));

/**
 * A docker that plays one whole run: `answer` is what the agent left in
 * `/out/answer.json`, `patch` the difference in the copy, and `fail` names a
 * step that ends 1 after printing the mark.
 */
function play({
  answer = '{"verdict":"fixed","reason":"r"}',
  patch = "",
  fail,
  prompt,
  missingCopy,
  logs = {},
  clock = [0, 0],
} = {}) {
  const calls = [];
  const run = (command, args, options = {}) => {
    calls.push({ command, args, env: options.env, stdinFile: options.stdinFile });
    // As the real runner does, the copy handed as standard input is opened.
    if (options.stdinFile?.startsWith(root)) closeSync(openSync(options.stdinFile, "r"));
    const line = args.join(" ");
    const ok = (stdout = "") => ({
      status: 0,
      stdout: Buffer.from(stdout),
      stderr: Buffer.alloc(0),
    });
    if (fail && line.includes(fail)) {
      return { status: 1, stdout: Buffer.alloc(0), stderr: Buffer.from(`${MARK}\n`) };
    }
    if (line.includes("git rev-parse HEAD")) return ok("c".repeat(40));
    if (line.includes("head -c")) return ok(answer);
    if (line.includes("diff --cached")) return ok(patch);
    if (command === "docker" && args[0] === "run" && args.includes("4g")) return ok(MARK);
    if (command === "docker" && args[0] === "logs") {
      const relay = logs[args[1].endsWith("-egress") ? "egress" : "model"] ?? {};
      return {
        status: relay.status ?? 0,
        stdout: Buffer.from(relay.stdout ?? ""),
        stderr: Buffer.from(relay.stderr ?? ""),
      };
    }
    return ok();
  };
  const times = [...clock];
  const result = runIsolatedReader(
    {
      name: "mw-test-reader",
      materialDir: join(root, "material"),
      copyTar: join(root, missingCopy ? "no-such-copy.tar" : "copy.tar"),
      model: "a-model",
      key: `${KEY}\n`,
      promptFile: prompt ? join(root, "PROMPT.md") : undefined,
    },
    { run, env: { PATH: "/nowhere" }, now: () => times.shift() },
  );
  return { result, calls, lines: calls.map((call) => [call.command, ...call.args].join(" ")) };
}

const agentCall = (calls) =>
  calls.find(
    (call) => call.command === "docker" && call.args[0] === "run" && call.args.includes("4g"),
  );

test("a run hands back the agent's two words, the bytes of the difference and the records", () => {
  const { result } = play({ patch: "diff --git a/x b/x\n" });
  assert.deepEqual(Object.keys(result), ["ok", "answer", "patch", "records", "measures"]);
  assert.equal(result.ok, true);
  assert.deepEqual(result.answer, { verdict: "fixed", reason: "r" });
  assert.equal(result.patch.toString(), "diff --git a/x b/x\n");
  assert.match(result.records, /^agent: ended 0\n/);
  assert.ok(result.records.includes(MARK));
});

test("no container is given a host path, and the key is in one child's environment and in no argument", () => {
  const { calls, lines } = play();
  for (const call of calls.filter((entry) => entry.command === "docker")) {
    const mounts = call.args.filter((_, index) => call.args[index - 1] === "-v");
    for (const mount of mounts) assert.match(mount, /^mw-test-reader-[0-9a-f]{8}-(work|in|out):\//);
    assert.ok(!call.args.includes("--mount") && !call.args.includes("--volumes-from"));
  }
  assert.ok(lines.every((line) => !line.includes(KEY)));
  const holders = calls.filter((call) =>
    Object.values(call.env ?? {}).some((value) => value.includes(KEY)),
  );
  assert.equal(holders.length, 1);
  assert.ok(holders[0].args.includes("/opt/update-reader/model-relay.mjs"));
  assert.equal(holders[0].env.MODEL_KEY, KEY);
  assert.ok(
    agentCall(calls).args.includes("CLAUDE_CODE_OAUTH_TOKEN=placeholder-the-relay-holds-the-key"),
  );
});

test("the agent's container alone trusts the egress relay's certificate and asks no resolver", () => {
  const { calls } = play();
  const agent = agentCall(calls);
  assert.ok(agent.args.includes("NODE_EXTRA_CA_CERTS=/opt/update-reader/registry.crt"));
  assert.equal(agent.args[agent.args.indexOf("--dns") + 1], "127.0.0.1");
  for (const call of calls.filter((entry) => entry !== agent)) {
    assert.ok(!call.args.some((arg) => arg.includes("NODE_EXTRA_CA_CERTS") || arg === "--dns"));
    assert.ok(!("NODE_EXTRA_CA_CERTS" in (call.env ?? {})));
  }
});

test("the procedure is placed in /in and named to the agent only when the caller hands one over", () => {
  const without = play();
  assert.ok(without.lines.every((line) => !line.includes("READER_PROMPT_FILE")));
  assert.ok(without.lines.every((line) => !line.includes(PROMPT_PATH)));

  const withPrompt = play({ prompt: true });
  const placed = withPrompt.calls.filter((call) => call.args.at(-1) === PROMPT_PATH);
  assert.equal(placed.length, 1);
  assert.equal(placed[0].stdinFile, join(root, "PROMPT.md"));
  assert.ok(placed[0].args.includes("none"), "the step that places it has no network");
  const agent = agentCall(withPrompt.calls);
  assert.ok(agent.args.includes(`READER_PROMPT_FILE=${PROMPT_PATH}`));
  assert.ok(
    agent.args.some((arg) => /-in:\/in:ro$/.test(arg)),
    "/in is read-only to the agent",
  );
  // The material goes in first, so it cannot hold the file the agent is started on.
  const order = withPrompt.lines.map((line) =>
    line.includes("tar -xf - -C /in") ? "material" : line.endsWith(PROMPT_PATH) ? "prompt" : "",
  );
  assert.deepEqual(order.filter(Boolean), ["material", "prompt"]);
});

test("an answer that is not exactly verdict and reason hands back no words", () => {
  const answers = [
    "not json",
    '{"verdict":"fixed"}',
    '{"verdict":"fixed","reason":"r","extra":1}',
    "null",
    "x".repeat(VERDICT_MAX_BYTES + 1),
  ];
  for (const answer of answers) {
    const { result } = play({ answer });
    assert.equal(result.ok, false);
    assert.deepEqual(Object.keys(result), ["ok", "failure", "step", "records"]);
    assert.match(
      result.failure,
      /^answer\.json (is not JSON|does not hold exactly verdict and reason)$/,
    );
    assert.equal(result.step, result.failure);
    assert.match(result.records, /^agent: ended 0\n/);
  }
});

test("a failure carries what a command printed only before the agent ran", () => {
  const before = play({ fail: "network create --internal" });
  assert.equal(before.result.ok, false);
  assert.equal(before.result.records, "");
  assert.equal(before.result.failure, `docker network create --internal ended 1: ${MARK}`);
  assert.equal(before.result.step, "docker network create --internal ended 1");

  // The first command is handed a path of this machine; step does not carry it.
  const first = play({ fail: "in.tar -C" });
  assert.equal(first.result.step, "tar -cf <path> -C ended 1");

  const afterAgent = play({ fail: "diff --cached" });
  assert.equal(afterAgent.result.ok, false);
  assert.equal(afterAgent.result.failure, "docker run --rm -i ended 1: (output withheld)");
  assert.equal(afterAgent.result.step, "docker run --rm -i ended 1");
});

test("an error no command made is named by its kind alone in step", () => {
  const { result } = play({ missingCopy: true });
  assert.equal(result.ok, false);
  assert.match(result.failure, /^ENOENT: .*no-such-copy\.tar/);
  assert.equal(result.step, "an error of the kind ENOENT");
});

test("every container, volume and network is taken down, after a run and after a failure", () => {
  for (const options of [{}, { fail: "network create --internal" }, { answer: "not json" }]) {
    const { lines } = play(options);
    const tail = lines.slice(-3);
    assert.match(tail[0], /^docker rm --force --volumes (\S+)-egress \1-model \1-agent \1-step$/);
    assert.match(tail[1], /^docker volume rm --force (\S+)-work \1-in \1-out$/);
    assert.match(tail[2], /^docker network rm (\S+)-inner \1-outer$/);
  }
});

const lines = (...entries) =>
  // Each stream ends with a line feed, as a relay's own output does.
  entries.map((entry) => `${typeof entry === "string" ? entry : JSON.stringify(entry)}\n`).join("");

test("the measures are the clock around the agent's container and the relays' own records of what they sent on", () => {
  const egress = lines(
    { at: "t", method: "GET", path: "/a", status: 200 },
    { at: "t", method: "GET", path: "/a/-/a-1.0.0.tgz", status: 304 },
    { at: "t", method: "GET", path: "/b", status: 502, broken: "ECONNRESET" },
    // Refused before anything was sent, whatever else the line carries.
    { at: "t", method: "PUT", path: "/a", refused: "method" },
    { at: "t", method: "GET", path: "/a", status: 200, refused: "path" },
    { at: "t", method: "GET", path: "/a", status: "200" },
    "not json",
    '"a string"',
    "null",
    "[1]",
    "",
  );
  const model = lines(
    "{",
    { at: "t", path: "/v1/messages", model: "a-model", status: 200, received: 512, sent: 9 },
    { at: "t", path: "/v1/messages", model: "a-model", status: 529, received: 0, sent: 0 },
    { at: "t", path: "/v1/messages", model: "a-model", status: 200, received: 7, broken: "x" },
    // Refused by the relay: nothing was forwarded.
    { at: "t", path: "/v1/other", status: 404, reason: "only POST /v1/messages is forwarded" },
    { at: "t", path: "/v1/messages", status: 200, received: "512" },
  );
  const { result, calls } = play({
    logs: {
      egress: { stdout: egress, stderr: lines({ status: 200 }, { status: 200 }) },
      model: { stdout: model, stderr: lines({ received: 1 }) },
    },
    clock: [1_000_000, 1_612_499],
  });
  assert.equal(result.ok, true);
  assert.deepEqual(result.measures, { agentSeconds: 612, modelRequests: 3, registryRequests: 3 });
  assert.deepEqual(Object.keys(result.measures), [
    "agentSeconds",
    "modelRequests",
    "registryRequests",
  ]);
  // The records still carry both streams of both relays.
  assert.ok(result.records.includes("not json") && result.records.includes('{"received":1}'));
  const logged = calls.filter((call) => call.command === "docker" && call.args[0] === "logs");
  assert.deepEqual(
    logged.map((call) => call.args[1].replace(/^.*-/, "")),
    ["egress", "model"],
  );
});

test("a run that sent nothing on measures 0, and a relay whose output cannot be read gives no measures", () => {
  const quiet = play({ clock: [5_000, 5_400] });
  assert.deepEqual(quiet.result.measures, {
    agentSeconds: 0,
    modelRequests: 0,
    registryRequests: 0,
  });
  const record = lines({ at: "t", method: "GET", path: "/a", status: 200, received: 1 });
  for (const relay of ["egress", "model"]) {
    const { result } = play({ logs: { [relay]: { status: 1, stdout: record } } });
    assert.equal(result.ok, true);
    assert.equal(result.measures, null);
    assert.deepEqual(result.answer, { verdict: "fixed", reason: "r" });
  }
});
